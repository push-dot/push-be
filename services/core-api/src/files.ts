/**
 * Where user file bytes live: the R2 bucket bound as FILES (push-files). Postgres keeps the metadata
 * and the object key. The interface is the part of R2Bucket core uses, so tests pass an in-memory bucket.
 */
import { HttpError } from "./http.ts";
import { query } from "./db.ts";
import type { Query } from "./db.ts";

export interface FileObject {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FilesBucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<object | null>;
  get(key: string): Promise<FileObject | null>;
  /** R2 takes up to 1000 keys per call. */
  delete(keys: string | Array<string>): Promise<void>;
}

export const sourceKey = (userId: string, sourceId: string): string => `sources/${userId}/${sourceId}`;

/** An employer's PDF attached to a conversation. */
export const attachmentObjectKey = (conversationId: string, id: string): string => `attachments/${conversationId}/${id}`;

/** Images live in their own bucket (IMAGES, push-images); their keys start with images/. */
export const imageObjectKey = (key: string): string => `images/${key}`;

export type Buckets = { files?: FilesBucket; images?: FilesBucket };

const bucketFor = (buckets: Buckets, key: string): FilesBucket | undefined => (key.startsWith("images/") ? buckets.images : buckets.files);

const unavailable = (): HttpError => new HttpError(503, "FILES_UNAVAILABLE", "file storage is not available");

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
