import assert from "node:assert/strict";
import { test } from "node:test";

import { stripImageMetadata } from "../src/image-metadata.ts";
import { handle } from "../src/handler.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { recorder } from "../test-support/recorder.ts";
import { resetLimits } from "../src/ratelimit.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production", PICTURE_UPLOADS: "on" };

const segment = (marker: number, payload: Array<number>): Array<number> => {
  const length = payload.length + 2;
  return [0xff, marker, (length >>> 8) & 0xff, length & 0xff, ...payload];
};

const JPEG_SCAN = [0x12, 0x34];

const jpegWithMetadata = () => new Uint8Array([
  0xff, 0xd8,
  ...segment(0xe1, [...new TextEncoder().encode("Exif"), 0, 0, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
  ...segment(0xe2, [1, 2, 3]),
  ...segment(0xfe, [...new TextEncoder().encode("COMMENT")]),
  ...segment(0xdb, new Array(65).fill(0)),
  ...segment(0xc0, [8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
  ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
  ...JPEG_SCAN,
  0xff, 0xd9,
]);

const jpegWithoutMetadata = () => new Uint8Array([
  0xff, 0xd8,
  ...segment(0xdb, new Array(65).fill(0)),
  ...segment(0xc0, [8, 0, 1, 0, 1, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
  ...segment(0xda, [1, 1, 0, 0, 0x3f, 0]),
  ...JPEG_SCAN,
  0xff, 0xd9,
]);

const pngChunk = (type: string, data: Array<number>): Array<number> => {
  const length = data.length;
  return [
    (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff,
    ...new TextEncoder().encode(type),
    ...data,
    0, 0, 0, 0,
  ];
};

const PNG_IHDR = pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const PNG_IDAT = pngChunk("IDAT", [1, 2, 3, 4]);
const PNG_IEND = pngChunk("IEND", []);

const pngWithMetadata = () => new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...PNG_IHDR,
  ...pngChunk("eXIf", [0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3]),
  ...pngChunk("tEXt", [...new TextEncoder().encode("Comment"), 0, ...new TextEncoder().encode("hello")]),
  ...PNG_IDAT,
  ...PNG_IEND,
]);

const pngWithoutMetadata = () => new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...PNG_IHDR,
  ...PNG_IDAT,
  ...PNG_IEND,
]);

const riffChunk = (fourcc: string, payload: Array<number>): Array<number> => {
  const size = payload.length;
  const bytes = [
    ...new TextEncoder().encode(fourcc),
    size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, (size >>> 24) & 0xff,
    ...payload,
  ];
  if (size % 2) {bytes.push(0);}
  return bytes;
};

const WEBP_VP8X = [0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const WEBP_VP8 = [0x00, 0x01, 0x02];

const webpWithMetadata = () => {
  const body = [
    ...riffChunk("VP8X", WEBP_VP8X),
    ...riffChunk("VP8 ", WEBP_VP8),
    ...riffChunk("EXIF", [1, 2, 3, 4]),
    ...riffChunk("XMP ", [0x3c, 0x78, 0x3e]),
  ];
  const size = 4 + body.length;
  return new Uint8Array([
    ...new TextEncoder().encode("RIFF"),
    size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, (size >>> 24) & 0xff,
    ...new TextEncoder().encode("WEBP"),
    ...body,
  ]);
};

const webpWithoutMetadata = () => {
  const body = [
    ...riffChunk("VP8X", [0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    ...riffChunk("VP8 ", WEBP_VP8),
  ];
  const size = 4 + body.length;
  return new Uint8Array([
    ...new TextEncoder().encode("RIFF"),
    size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, (size >>> 24) & 0xff,
    ...new TextEncoder().encode("WEBP"),
    ...body,
  ]);
};

const hasMarker = (bytes: Uint8Array, marker: number): boolean => {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === marker) {return true;}
  }
  return false;
};

test("JPEG APP1, APP2 and COM segments are removed and the scan is kept", () => {
  const stripped = stripImageMetadata(jpegWithMetadata(), "image/jpeg");
  assert.deepEqual(stripped, jpegWithoutMetadata());
  assert.equal(hasMarker(stripped, 0xe1), false);
  assert.equal(hasMarker(stripped, 0xe2), false);
  assert.equal(hasMarker(stripped, 0xfe), false);
  assert.equal(String.fromCharCode(...stripped).includes("Exif"), false);
  assert.equal(stripped[0], 0xff);
  assert.equal(stripped[1], 0xd8);
  assert.deepEqual([...stripped.subarray(-2)], [0xff, 0xd9]);
});

test("PNG eXIf and tEXt chunks are removed and the image chunks stay", () => {
  const stripped = stripImageMetadata(pngWithMetadata(), "image/png");
  assert.deepEqual(stripped, pngWithoutMetadata());
  const text = String.fromCharCode(...stripped);
  assert.equal(text.includes("eXIf"), false);
  assert.equal(text.includes("tEXt"), false);
  assert.ok(text.includes("IHDR"));
  assert.ok(text.includes("IDAT"));
  assert.ok(text.includes("IEND"));
});

test("WebP EXIF/XMP chunks are removed, VP8X flags cleared and RIFF size updated", () => {
  const stripped = stripImageMetadata(webpWithMetadata(), "image/webp");
  assert.deepEqual(stripped, webpWithoutMetadata());
  const size = stripped[4] + stripped[5] * 0x1_00 + stripped[6] * 0x1_00_00 + stripped[7] * 0x1_00_00_00;
  assert.equal(size, stripped.length - 8);
  const text = String.fromCharCode(...stripped);
  assert.equal(text.includes("EXIF"), false);
  assert.equal(text.includes("XMP "), false);
  assert.equal(stripped[20] & 0x0c, 0);
});

test("unsupported formats and malformed metadata pass through unchanged", () => {
  const heic = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 1, 2, 3]);
  assert.deepEqual(stripImageMetadata(heic, "image/heic"), heic);
  const truncatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00]);
  assert.deepEqual(stripImageMetadata(truncatedJpeg, "image/jpeg"), truncatedJpeg);
  const truncatedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.deepEqual(stripImageMetadata(truncatedPng, "image/png"), truncatedPng);
});

test("an image upload stores stripped bytes and the row keeps their size", async () => {
  resetLimits();
  const bucket = new MemoryBucket();
  const { calls, query } = recorder();
  const original = jpegWithMetadata();
  const form = new FormData();
  form.set("file", new File([original], "photo.jpg", { type: "image/jpeg" }));
  const res = await handle(new Request("https://core.example/api/v1/uploads/images", {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000aa" },
    body: form,
  }), { ...ENV, IMAGES: bucket }, { query, now: () => NOW });
  assert.equal(res.status, 201);
  const body: { data: { key: string } } = await res.json();
  const stored = bucket.objects.get(`images/${body.data.key}`);
  assert.ok(stored);
  assert.equal(hasMarker(stored.bytes, 0xe1), false);
  assert.equal(String.fromCharCode(...stored.bytes).includes("Exif"), false);
  assert.ok(stored.bytes.length < original.length);
  const insert = calls.find((call) => call.sql.startsWith("INSERT INTO upload_images"));
  assert.equal(insert?.params[5], stored.bytes.length);
});