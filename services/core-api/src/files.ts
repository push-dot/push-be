/**
 * Where user file bytes live: the R2 bucket bound as FILES (push-files). Postgres keeps the metadata
 * and the object key. The interface is the part of R2Bucket core uses, so tests pass an in-memory bucket.
 */
import { HttpError } from "./http.ts";
import { one, query } from "./db.ts";
import type { Query } from "./db.ts";

export interface FileObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface ListedObject {
  key: string;
  uploaded: Date;
}

export interface ObjectList {
  objects: Array<ListedObject>;
  truncated: boolean;
  cursor?: string;
}

export interface FilesBucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<object | null>;
  get(key: string): Promise<FileObject | null>;
  /** R2 takes up to 1000 keys per call. */
  delete(keys: string | Array<string>): Promise<void>;
  /** R2 returns at most 1000 objects per call. */
  list(options: { limit?: number; cursor?: string; startAfter?: string }): Promise<ObjectList>;
}

export const sourceKey = (userId: string, sourceId: string): string => `sources/${userId}/${sourceId}`;

/** An employer's PDF attached to a conversation. */
export const attachmentObjectKey = (conversationId: string, id: string): string => `attachments/${conversationId}/${id}`;

/** Images live in their own bucket (IMAGES, push-images); their keys start with images/. */
export const imageObjectKey = (key: string): string => `images/${key}`;

export type Buckets = { files?: FilesBucket; images?: FilesBucket };

const bucketFor = (buckets: Buckets, key: string): FilesBucket | undefined => (key.startsWith("images/") ? buckets.images : buckets.files);

const unavailable = (): HttpError => new HttpError(503, "FILES_UNAVAILABLE", "file storage is not available");

/** The bucket an upload writes to. Bytes never go to Postgres, so without one the upload is 503 NOT_CONFIGURED. */
export const requireFilesBucket = (bucket: FilesBucket | undefined): FilesBucket => {
  if (!bucket) {throw new HttpError(503, "NOT_CONFIGURED", "file storage is not configured");}
  return bucket;
};

/** The object's bytes, or null when the object is gone. 503 when the row has a key but no bucket is bound. */
export const readFile = async (bucket: FilesBucket | undefined, key: string): Promise<Uint8Array<ArrayBuffer> | null> => {
  if (!bucket) {throw unavailable();}
  const object = await bucket.get(key);
  return object ? new Uint8Array(await object.arrayBuffer()) : null;
};

export const objectKeyOf = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

// Ten minutes covers a copy (apply, contact merge, bin restore) that read the row before its delete committed.
const PURGE_GRACE_MS = 10 * 60 * 1000;
const PURGE_BATCH = 500;
const REFERENCED = `EXISTS (SELECT 1 FROM sources s WHERE s.object_key = p.object_key)
  OR EXISTS (SELECT 1 FROM application_files f WHERE f.object_key = p.object_key)
  OR EXISTS (SELECT 1 FROM material_bin b WHERE b.snapshot ? 'object_key' AND b.snapshot->>'object_key' = p.object_key)
  OR EXISTS (SELECT 1 FROM upload_images i WHERE i.object_key = p.object_key)
  OR EXISTS (SELECT 1 FROM conversation_attachments a WHERE a.object_key = p.object_key)
  OR EXISTS (SELECT 1 FROM workspace_files w WHERE w.object_key = p.object_key)`;

/**
 * Deletes the objects whose last row is gone. A queued key that a row still references is dropped from
 * the queue and kept in R2; that row's own delete queues it again.
 */
export const purgeFiles = async (q: Query, buckets: Buckets, now: Date): Promise<number> => {
  if (!buckets.files && !buckets.images) {return 0;}
  await query(q, `DELETE FROM file_purges p WHERE ${REFERENCED}`);
  const cutoff = new Date(now.getTime() - PURGE_GRACE_MS).toISOString();
  let purged = 0;
  for (let round = 0; round < 10; round += 1) {
    const { rows } = await query(q,
      `SELECT p.object_key FROM file_purges p WHERE p.created_at < $1 AND NOT (${REFERENCED}) ORDER BY p.created_at LIMIT ${PURGE_BATCH}`,
      [cutoff]);
    const queued = rows.map((row) => String(row.object_key));
    if (queued.length === 0) {break;}
    // A key whose bucket is not bound here stays queued for a deployment that has it.
    const keys = queued.filter((key) => bucketFor(buckets, key));
    for (const bucket of [buckets.files, buckets.images]) {
      const mine = keys.filter((key) => bucket && bucketFor(buckets, key) === bucket);
      if (bucket && mine.length > 0) {await bucket.delete(mine);}
    }
    if (keys.length > 0) {await query(q, "DELETE FROM file_purges WHERE object_key = ANY($1::text[])", [keys]);}
    purged += keys.length;
    if (queued.length < PURGE_BATCH || keys.length === 0) {break;}
  }
  return purged;
};

// An upload can wait for its row, and 7 days leave time to look at what a sweep would take.
const ORPHAN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// One list page per bucket keeps a daily run well inside a Worker's limits; the saved position lets
// the next run carry on, so a large bucket is still covered over several days.
const SWEEP_LIMIT = 1000;
const SWEEP_PREFIXES = {
  files: ["sources/", "applications/", "attachments/", "workspace/"],
  images: ["images/"],
} as const;

const QUEUE_ORPHANS = `INSERT INTO file_purges (object_key)
  SELECT p.object_key FROM unnest($1::text[]) AS p(object_key) WHERE NOT (${REFERENCED})
  ON CONFLICT (object_key) DO NOTHING`;
const FIND_ORPHANS = `SELECT p.object_key FROM unnest($1::text[]) AS p(object_key)
  WHERE NOT (${REFERENCED}) AND NOT EXISTS (SELECT 1 FROM file_purges f WHERE f.object_key = p.object_key)`;

/** "queue" puts orphans on the purge queue; "log" only logs what it would queue (a new environment's first week). */
export type SweepMode = "queue" | "log";

const sweepBucket = async (q: Query, name: keyof typeof SWEEP_PREFIXES, bucket: FilesBucket, now: Date, mode: SweepMode): Promise<number> => {
  const saved = await one(q, "SELECT after_key FROM storage_sweeps WHERE bucket = $1", [name]);
  let after = typeof saved?.after_key === "string" ? saved.after_key : "";
  let cursor: string | undefined;
  let seen = 0;
  let queued = 0;
  const cutoff = now.getTime() - ORPHAN_AGE_MS;
  while (seen < SWEEP_LIMIT) {
    const page = await bucket.list({ limit: SWEEP_LIMIT - seen, ...(cursor ? { cursor } : after ? { startAfter: after } : {}) });
    seen += page.objects.length;
    const old = page.objects
      .filter((object) => object.uploaded.getTime() < cutoff && SWEEP_PREFIXES[name].some((prefix) => object.key.startsWith(prefix)))
      .map((object) => object.key);
    if (old.length > 0 && mode === "queue") {queued += (await query(q, QUEUE_ORPHANS, [old])).rowCount;}
    if (old.length > 0 && mode === "log") {
      const found = (await query(q, FIND_ORPHANS, [old])).rows.map((row) => String(row.object_key));
      queued += found.length;
      if (found.length > 0) {console.info(JSON.stringify({ event: "orphan_sweep_log_only", bucket: name, count: found.length, keys: found.slice(0, 50) }));}
    }
    // The end of the bucket: the next run starts over from the first key.
    if (!page.truncated || !page.cursor || page.objects.length === 0) {
      after = "";
      break;
    }
    after = page.objects.at(-1)?.key ?? after;
    cursor = page.cursor;
  }
  await query(q,
    "INSERT INTO storage_sweeps (bucket, after_key) VALUES ($1, $2) ON CONFLICT (bucket) DO UPDATE SET after_key = EXCLUDED.after_key",
    [name, after]);
  return queued;
};

/**
 * Queues for purge every object older than a day that no row references: an upload whose row was
 * never written, or a key a failed delete left behind. The hourly purgeFiles removes them.
 */
export const sweepOrphans = async (q: Query, buckets: Buckets, now: Date, mode: SweepMode = "log"): Promise<number> => {
  let queued = 0;
  if (buckets.files) {queued += await sweepBucket(q, "files", buckets.files, now, mode);}
  if (buckets.images) {queued += await sweepBucket(q, "images", buckets.images, now, mode);}
  return queued;
};
