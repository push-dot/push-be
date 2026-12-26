import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { parityGroup } from "./parity/harness.ts";

// The bytes of the seeded sources and image (parity/seed.sql keeps only their keys).
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
// A copy: a small Buffer is a view into Node's shared pool.
const hex = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "hex"));
const SOURCE_BYTES = [
  ["sources/f1000000-0000-4000-8000-000000000001", text("hello 이력서")],
  ["sources/f1000000-0000-4000-8000-000000000002", hex("255044462d312e340a")],
  ["sources/f1000000-0000-4000-8000-000000000003", text("# x")],
  ["sources/f1000000-0000-4000-8000-000000000004", text("other")],
] as const;
const IMAGE_KEY = `images/${"0123456789abcdef".repeat(2)}.png`;

test("source, image and career evidence routes answer like the python routes", async (t) => {
  const files = new MemoryBucket();
  for (const [key, bytes] of SOURCE_BYTES) {await files.put(key, bytes);}
  const images = new MemoryBucket();
  await images.put(IMAGE_KEY, hex("89504e470d0a1a0a0000000d49484452"));
  const out = await parityGroup("sources", { APP_ENV: "production", PICTURE_UPLOADS: "on", FILES: files, IMAGES: images });
  if (!out.ran) {return t.skip("no recorded queries; run with PARITY_PG_URL");}
  assert.deepEqual(out.mismatches, []);
});
