// New pictures are taken only with PICTURE_UPLOADS "on": the upload route and the photo of a sign-in provider.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { fillProviderProfile } from "../src/routes/provider-profile.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { ctxFor, recorder, USER } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PHOTO = "https://lh3.googleusercontent.com/a/abc=s96-c";
const OFF = [["off", "off"], ["no value", undefined], ["another value", "true"]] as const;

const upload = (language: string): Request => {
  const form = new FormData();
  form.set("file", new File([PNG], "a.png", { type: "image/png" }));
  return new Request("https://core.example/api/v1/uploads/images", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": crypto.randomUUID(), "accept-language": language }, body: form,
  });
};

const send = async (value: string | undefined, language = "ko") => {
  resetLimits();
  const [bucket, request] = [new MemoryBucket(), upload(language)];
  const { calls, query } = recorder();
  const res = await handle(request, { APP_ENV: "production", IMAGES: bucket, PICTURE_UPLOADS: value }, { query, now: () => new Date() });
  const body: { error?: { code: string; message: string; details: unknown } } = await res.json();
  return { status: res.status, error: body.error, bucket, calls, request };
};

for (const [name, value] of OFF) {
  test(`with ${name} a picture upload is refused before the body is read, and nothing is written`, async () => {
    const out = await send(value);
    assert.equal(out.status, 422);
    assert.deepEqual(out.error, { ...out.error, code: "PICTURE_UPLOADS_OFF", details: { field: "file" } });
    assert.equal(out.error?.message, "지금은 사진을 올릴 수 없어요. 곧 다시 열게요.");
    assert.equal(out.request.bodyUsed, false);
    assert.equal(out.bucket.objects.size, 0);
    assert.equal(out.calls.some((call) => /INSERT INTO (upload_images|idempotency_keys)/.test(call.sql)), false);
  });
}

test("the refusal is in English for an English reader", async () => {
  const out = await send("off", "en");
  assert.equal(out.error?.message, "Photo uploads are off for now. We'll open them again soon.");
});

test("with on a picture upload is stored", async () => {
  const out = await send("on");
  assert.equal(out.status, 201);
  assert.equal(out.bucket.objects.size, 1);
});

const signIn = async (value: string | undefined) => {
  const fetched: Array<string> = [];
  const db = recorder((sql): Array<Row> | null => (sql.startsWith("SELECT avatar_key") ? [{ avatar_key: null }] : null));
  const images = new MemoryBucket();
  const ctx = ctxFor({
    query: db.query, now: () => new Date(),
    fetch: async (input) => { fetched.push(String(input)); return new Response(PNG); },
  }, { APP_ENV: "production", IMAGES: images, PICTURE_UPLOADS: value });
  await fillProviderProfile(ctx, USER, { name: "Ada", picture: PHOTO });
  return { fetched, images, calls: db.calls };
};

for (const [name, value] of OFF) {
  test(`with ${name} a sign-in neither fetches nor stores the provider photo, and keeps the name`, async () => {
    const out = await signIn(value);
    assert.deepEqual([out.fetched, out.images.objects.size], [[], 0]);
    assert.equal(out.calls.some((call) => /upload_images|SET avatar_key/.test(call.sql)), false);
    assert.equal(out.calls.some((call) => call.sql.startsWith("UPDATE users")), true);
  });
}

test("with on a sign-in stores the provider photo", async () => {
  const out = await signIn("on");
  assert.equal(out.fetched.length, 1);
  assert.equal(out.images.objects.size, 1);
});
