import { query } from "./db.ts";
import type { Query } from "./db.ts";
import type { FilesBucket } from "./files.ts";

const TABLES = ["reads", "results"] as const;
const BATCH = 1000;

/**
 * Hourly: new lines of access.reads and access.results go to a bucket whose lock rule forbids changing or deleting them,
 * so the database owner cannot take a line back. Marked by row, not by the highest number: a request that was committed
 * late has a low number. A failure between the two steps copies the lines once more, which does no harm.
 */
export const copyAccessLog = async (db: Query, bucket: Pick<FilesBucket, "put"> | undefined, now: Date): Promise<number> => {
  if (!bucket) {return 0;}
  let copied = 0;
  for (const table of TABLES) {
    const { rows } = await query(db,
      `SELECT id::text, (to_jsonb(r) - 'copied_at')::text AS line FROM access.${table} r WHERE copied_at IS NULL ORDER BY id LIMIT ${BATCH}`, []);
    if (rows.length === 0) {continue;}
    const lines = new TextEncoder().encode(rows.map((row) => `${String(row.line)}\n`).join(""));
    await bucket.put(`${table}/${now.toISOString()}-${crypto.randomUUID()}.jsonl`, lines, { httpMetadata: { contentType: "application/x-ndjson" } });
    await query(db, `UPDATE access.${table} SET copied_at = $1 WHERE id = ANY ($2::bigint[])`, [now.toISOString(), rows.map((row) => String(row.id))]);
    copied += rows.length;
  }
  return copied;
};

/** Records older than ACCESS_LOG_DAYS go, from the database and the bucket. A bucket lock, where there is one, wins. */
export const expireAccessLog = async (db: Query, bucket: Pick<FilesBucket, "delete" | "list"> | undefined, days: number, now: Date): Promise<void> => {
  if (!bucket) {return;}
  await query(db, "SELECT access.expire($1::int)", [days]);
  const before = new Date(now.getTime() - days * 86_400_000).toISOString();
  for (const table of TABLES) {
    const { objects } = await bucket.list({ startAfter: `${table}/`, limit: BATCH });
    const old = objects.flatMap(({ key }) => (key.startsWith(`${table}/`) && key < `${table}/${before}` ? [key] : []));
    if (old.length > 0) {await bucket.delete(old);}
  }
};
