/**
 * Where Code attachment bytes live: the R2 bucket bound as ATTACHMENTS. Postgres keeps only metadata.
 * The interface is the part of R2Bucket code-api uses, so tests can pass an in-memory bucket.
 */

export interface BlobObject {
  arrayBuffer(): Promise<ArrayBuffer>;
  customMetadata?: Record<string, string>;
}

export interface BlobBucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<object | null>;
  get(key: string): Promise<BlobObject | null>;
  /** R2 takes up to 1000 keys per call. */
  delete(keys: string | Array<string>): Promise<void>;
}

export function attachmentKey(ownerUserId: string, id: string): string {
  return `attachments/${ownerUserId}/${id}`;
}

/** A session's latest mid-run checkpoint (one object, overwritten). Not an attachment: no row, no quota. */
export function checkpointKey(sessionId: string): string {
  return `checkpoints/${sessionId}`;
}
