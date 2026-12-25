import { decodeCursor, encodeCursor, formatCursorTimestamp } from "../time.ts";
import type { DbValue, Deps } from "../types.ts";
import { fieldError, parseUuid } from "../http.ts";

export type Row = Awaited<ReturnType<Deps["query"]>>[number];

export const rowOf = (entries: Iterable<readonly [string, DbValue]>): Row => Object.fromEntries(entries);

export function cursorPair(url: URL, rid: string): { at: string | null; id: string | null } | Response {
  const cur = url.searchParams.get("cursor");
  if (!cur) {return { at: null, id: null };}
  try {
    const decoded = decodeCursor(cur);
    const id = parseUuid(decoded.id);
    if (!id) {throw new Error("bad cursor");}
    // parseUtc also takes Date-parsable text Postgres may reject; send canonical ISO.
    return { at: formatCursorTimestamp(decoded.createdAt), id };
  } catch {
    return fieldError("cursor", "invalid cursor", rid);
  }
}

// Reads for a session that is already authenticated. Each is one round
// trip: visibility, then the page, job, or cancel, in a single statement.
// $1 conversation, $2 user, $3 the user's company. A company conversation
// is visible to every current member and to no one else, its author included
// once they leave; in a personal one only the author's rows are.
export const SCOPED_FOUND = "WITH found AS (SELECT id, company_id FROM conversations WHERE id = $1::uuid "
  + "AND ((company_id IS NULL AND user_id = $2::uuid) OR ($3::uuid IS NOT NULL AND company_id = $3::uuid)))";

export const ACTIVE_JOB = "SELECT j.id FROM chat_jobs j JOIN found ON found.id = j.conversation_id "
  + "WHERE j.status IN ('PENDING', 'RUNNING') AND (found.company_id IS NOT NULL OR j.user_id = $2::uuid) "
  + "ORDER BY j.created_at DESC LIMIT 1";

// The same reads by bot. $1 a bot id or `push`, $2 the caller. `found` is empty
// for a bot with no thread. Only core derives the Push Bot's id and inserts its
// row, so `push` is matched by kind and is seen before that row exists.
export const BOT_FOUND = "WITH bot AS (SELECT b.id FROM bots b WHERE b.user_id = $2::uuid AND b.deleted_at IS NULL "
  + "AND (b.id::text = $1 OR ($1 = 'push' AND b.kind = 'push'))), "
  + "found AS (SELECT c.id, c.company_id FROM conversations c JOIN bot ON bot.id = c.bot_id)";

export const BOT_SEEN = "COALESCE((SELECT id::text FROM bot), CASE WHEN $1 = 'push' THEN $1 END) AS bot_id";

export const present = (value: unknown): boolean => (value !== null && value !== undefined) && value !== "";

export function pageBody<T extends { id: string; createdAt: string; updatedAt?: string }>(rows: Array<Row>, limit: number, map: (row: Row) => T) {
  const more = rows.length > limit;
  const items = (more ? rows.slice(0, limit) : rows).map(map);
  let nextCursor: string | null = null;
  const last = items.at(-1);
  if (more && last) {
    const stamp = String(last.updatedAt ?? last.createdAt);
    const id = String(last.id);
    nextCursor = encodeCursor(stamp, id);
  }
  return { data: items, page: { nextCursor, hasMore: more } };
}
