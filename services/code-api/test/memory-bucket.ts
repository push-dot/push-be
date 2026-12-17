import type { BlobBucket, BlobObject } from "../src/blobs.ts";

/** An in-memory stand-in for the ATTACHMENTS R2 bucket. */
export class MemoryBucket implements BlobBucket {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string; customMetadata?: Record<string, string> }>();
  readonly deleted: Array<string> = [];

  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }): Promise<object | null> {
    this.objects.set(key, { bytes: value.slice(), contentType: options?.httpMetadata?.contentType ?? "", ...(options?.customMetadata && { customMetadata: options.customMetadata }) });
    return Promise.resolve(null);
  }

  get(key: string): Promise<BlobObject | null> {
    const found = this.objects.get(key);
    if (!found) {return Promise.resolve(null);}
    const copy = found.bytes.slice();
    return Promise.resolve({ arrayBuffer: () => Promise.resolve(copy.buffer), customMetadata: found.customMetadata });
  }

  delete(keys: string | Array<string>): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) {
      this.objects.delete(key);
      this.deleted.push(key);
    }
    return Promise.resolve();
  }
}
