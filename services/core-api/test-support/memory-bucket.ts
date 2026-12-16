import type { FileObject, FilesBucket } from "../src/files.ts";

/** An in-memory stand-in for the FILES R2 bucket. */
export class MemoryBucket implements FilesBucket {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  readonly deleted: Array<string> = [];

  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<object | null> {
    this.objects.set(key, { bytes: value.slice(), contentType: options?.httpMetadata?.contentType ?? "" });
    return Promise.resolve(null);
  }

  get(key: string): Promise<FileObject | null> {
    const found = this.objects.get(key);
    if (!found) {return Promise.resolve(null);}
    const copy = found.bytes.slice();
    return Promise.resolve({ arrayBuffer: () => Promise.resolve(copy.buffer) });
  }

  delete(keys: string | Array<string>): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) {
      this.objects.delete(key);
      this.deleted.push(key);
    }
    return Promise.resolve();
  }
}
