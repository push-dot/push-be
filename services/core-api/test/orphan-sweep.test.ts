import assert from "node:assert/strict";
import { test } from "node:test";

import type { Query } from "../src/db.ts";
import { sweepOrphans } from "../src/files.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";

const NOW = new Date("2026-12-16T03:45:00Z");
const OLD = new Date("2026-12-14T00:00:00Z");

/** Saves the sweep position like storage_sweeps and records the keys offered to file_purges; no row references any key. */
const fakeDb = () => {
  const saved = new Map<string, string>();
  const offered: Array<string> = [];
  const query: Query = async (sql, params = []) => {
    if (sql.startsWith("SELECT after_key")) {
      const after = saved.get(String(params[0]));
      return { rows: after === undefined ? [] : [{ after_key: after }], rowCount: after === undefined ? 0 : 1 };
    }
    if (sql.startsWith("INSERT INTO file_purges")) {
      const keys = params[0];
      assert.ok(Array.isArray(keys));
      offered.push(...keys.map(String));
      return { rows: [], rowCount: keys.length };
    }
    if (sql.startsWith("INSERT INTO storage_sweeps")) {
      saved.set(String(params[0]), String(params[1]));
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return { query, saved, offered };
};

const fill = (bucket: MemoryBucket, keys: Array<string>, uploaded: Date): void => {
  for (const key of keys) {bucket.objects.set(key, { bytes: new Uint8Array([1]), contentType: "", uploaded });}
};

test("the sweep offers only old objects under the known prefixes of each bucket", async () => {
  const files = new MemoryBucket();
  const images = new MemoryBucket();
  fill(files, ["sources/u/1", "applications/a/1", "attachments/c/1", "workspace/c/a.pdf", "other/x"], OLD);
  fill(files, ["sources/u/new"], NOW);
  fill(images, ["images/a.png", "sources/u/misplaced"], OLD);
  const db = fakeDb();
  assert.equal(await sweepOrphans(db.query, { files, images }, NOW), 5);
  assert.deepEqual([...db.offered].sort(), ["applications/a/1", "attachments/c/1", "images/a.png", "sources/u/1", "workspace/c/a.pdf"]);
  assert.deepEqual([...db.saved], [["files", ""], ["images", ""]]);
  assert.equal(files.deleted.length + images.deleted.length, 0, "the hourly purge deletes, not the sweep");
});

test("a run looks at 1000 objects at most and the next run carries on where it stopped", async () => {
  const files = new MemoryBucket();
  const keys = Array.from({ length: 1500 }, (_, i) => `sources/u/${String(i).padStart(4, "0")}`);
  fill(files, keys, OLD);
  const db = fakeDb();
  assert.equal(await sweepOrphans(db.query, { files }, NOW), 1000);
  assert.equal(db.saved.get("files"), keys[999]);
  assert.equal(await sweepOrphans(db.query, { files }, NOW), 500);
  assert.equal(db.saved.get("files"), "", "the end of the bucket starts the next run over");
  assert.deepEqual(db.offered, keys);
});

test("with no bucket bound the sweep does nothing", async () => {
  const db = fakeDb();
  assert.equal(await sweepOrphans(db.query, {}, NOW), 0);
  assert.equal(db.saved.size, 0);
});
