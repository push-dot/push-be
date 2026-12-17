import type { FileObject, FilesBucket, ObjectList } from "../src/files.ts";

/** An in-memory stand-in for the FILES R2 bucket. */
export class MemoryBucket implements FilesBucket {
  readonly objects = new Map<string, { bytes: Uint8Array; contentType: string; uploaded: Date }>();
  readonly deleted: Array<string> = [];

  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<object | null> {
    this.objects.set(key, { bytes: value.slice(), contentType: options?.httpMetadata?.contentType ?? "", uploaded: new Date() });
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

  /** Keys in order, like R2; the cursor is the last key returned. */
  list(options: { limit?: number; cursor?: string; startAfter?: string }): Promise<ObjectList> {
    const after = options.cursor ?? options.startAfter ?? "";
    const keys = [...this.objects.keys()].filter((key) => key > after).sort();
    const page = keys.slice(0, options.limit ?? 1000);
    const truncated = page.length < keys.length;
    const objects = page.map((key) => ({ key, uploaded: this.objects.get(key)?.uploaded ?? new Date(0) }));
    return Promise.resolve(truncated ? { objects, truncated, cursor: page.at(-1) } : { objects, truncated });
  }
}
