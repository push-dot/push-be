import assert from "node:assert/strict";
import { test } from "node:test";

import type { Row } from "../src/db.ts";
import { BAD_FORMS } from "../test-support/bad-forms.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production", PICTURE_UPLOADS: "on" };

{
const path = "/api/v1/uploads/images/%E0%A4%A";
  test(`a malformed percent-encoding in ${path.split("/")[3]} is a 400, not a 500`, async () => {
    const { handle } = await import("../src/handler.ts");
    const { query } = recorder();
    const res = await handle(new Request("https://core.example" + path, { headers: { authorization: "Bearer t" } }), ENV, { query, now: () => NOW });
    assert.equal(res.status, 400);
  });
}

{
const path = "/api/v1/uploads/images";
const limit = 10 << 20;
  test(`an upload to ${path} declaring more than the limit is refused with 413`, async () => {
    const { handle } = await import("../src/handler.ts");
    const { calls, query } = recorder();
    const request = new Request("https://core.example" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000001",
        "content-type": "multipart/form-data; boundary=x", "content-length": String(limit + (1 << 20)),
      },
      body: "--x--",
    });
    const res = await handle(request, ENV, { query, now: () => NOW });
    assert.equal(res.status, 413);
    assert.equal(calls.some((c) => c.sql.includes("INSERT INTO upload_images") || c.sql.includes("INSERT INTO sources")), false);
  });
}


test("an image upload whose body is no readable form is a 400", async () => {
  const { handle } = await import("../src/handler.ts");
  const { resetLimits } = await import("../src/ratelimit.ts");
  for (const [name, type, body] of BAD_FORMS) {
    resetLimits();
    const { query } = recorder();
    const res = await handle(new Request("https://core.example/api/v1/uploads/images", {
      method: "POST", headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000003", "content-type": type }, body,
    }), { ...ENV, IMAGES: new MemoryBucket() }, { query, now: () => NOW });
    assert.equal(res.status, 400, name);
    assert.match(await res.text(), /VALIDATION_ERROR/, name);
  }
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

const imageUpload = (): Request => {
  const form = new FormData();
  form.set("file", new File([PNG], "a.png", { type: "image/png" }));
  return new Request("https://core.example/api/v1/uploads/images", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-000000000002" }, body: form,
  });
};

test("an image upload puts the bytes in R2 and the row keeps the key and size", async () => {
  const { handle } = await import("../src/handler.ts");
  const { resetLimits } = await import("../src/ratelimit.ts");
  resetLimits();
  const bucket = new MemoryBucket();
  const { calls, query } = recorder();
  const res = await handle(imageUpload(), { ...ENV, IMAGES: bucket }, { query, now: () => NOW });
  assert.equal(res.status, 201);
  const body: { data: { key: string } } = await res.json();
  const { data } = body;
  assert.deepEqual([...bucket.objects.keys()], [`images/${data.key}`]);
  assert.equal(bucket.objects.get(`images/${data.key}`)?.contentType, "image/png");
  const insert = calls.find((c) => c.sql.startsWith("INSERT INTO upload_images"));
  assert.deepEqual(insert?.params.slice(3), [NOW.toISOString(), `images/${data.key}`, PNG.length]);
});

test("without the IMAGES bucket an image upload is 503 NOT_CONFIGURED and writes no row", async () => {
  const { handle } = await import("../src/handler.ts");
  const { resetLimits } = await import("../src/ratelimit.ts");
  resetLimits();
  const { calls, query } = recorder();
  const res = await handle(imageUpload(), ENV, { query, now: () => NOW });
  assert.equal(res.status, 503);
  const body: { error: { code: string } } = await res.json();
  assert.equal(body.error.code, "NOT_CONFIGURED");
  assert.equal(calls.some((c) => c.sql.includes("INSERT INTO upload_images")), false);
});

test("an OAuth profile photo is skipped without the IMAGES bucket", async () => {
  const { storeImage } = await import("../src/routes/images.ts");
  const { calls, query } = recorder();
  assert.equal(await storeImage(query, undefined, "u", PNG, NOW.toISOString()), null);
  assert.equal(calls.length, 0);
});

test("an image read serves the R2 object; a row without a key is 404", async () => {
  const { handle } = await import("../src/handler.ts");
  const bucket = new MemoryBucket();
  const key = "0123456789abcdef0123456789abcdef.png";
  await bucket.put(`images/${key}`, PNG);
  const read = (row: Row) => handle(new Request(`https://core.example/api/v1/uploads/images/${key}`),
    { ...ENV, IMAGES: bucket }, { query: recorder((sql) => (sql.startsWith("SELECT object_key") ? [row] : null)).query, now: () => NOW });
  const fromR2 = await read({ object_key: `images/${key}` });
  assert.equal(fromR2.status, 200);
  assert.deepEqual(new Uint8Array(await fromR2.arrayBuffer()), PNG);
  assert.equal((await read({ object_key: null })).status, 404);
  assert.equal((await read({ object_key: "images/gone.png" })).status, 404);
});

test("an OAuth profile photo over the storage quota is skipped", async () => {
  const { storeImage } = await import("../src/routes/images.ts");
  const bucket = new MemoryBucket();
  const full = recorder((sql) => (sql.includes("AS used_bytes") ? [{ plan: "FREE", used_bytes: (200 << 20) - PNG.length + 1 }] : null));
  assert.equal(await storeImage(full.query, bucket, "u", PNG, NOW.toISOString()), null);
  assert.equal(bucket.objects.size, 0);
  const room = recorder((sql) => (sql.includes("AS used_bytes") ? [{ plan: "FREE", used_bytes: (200 << 20) - PNG.length }] : null));
  const key = await storeImage(room.query, bucket, "u", PNG, NOW.toISOString());
  assert.ok(key && bucket.objects.has(`images/${key}`));
});

test("an image's type comes from its bytes, not the declared type", async () => {
  const { handle } = await import("../src/handler.ts");
  const { resetLimits } = await import("../src/ratelimit.ts");
  const send = (bytes: Uint8Array<ArrayBuffer>, type: string, key: string) => {
    const form = new FormData();
    form.set("file", new File([bytes], "a", { type }));
    return handle(new Request("https://core.example/api/v1/uploads/images", {
      method: "POST", headers: { authorization: "Bearer t", "idempotency-key": key }, body: form,
    }), { ...ENV, IMAGES: new MemoryBucket() }, { query: recorder().query, now: () => NOW });
  };
  resetLimits();
  const jpeg = await send(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]), "image/png", "00000000-0000-4000-8000-000000000003");
  assert.equal(jpeg.status, 201);
  const body: { data: { key: string } } = await jpeg.json();
  assert.match(body.data.key, /\.jpg$/);
  resetLimits();
  const text = await send(new TextEncoder().encode("not an image"), "image/png", "00000000-0000-4000-8000-000000000004");
  assert.equal(text.status, 400);
});
