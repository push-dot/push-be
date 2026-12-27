import assert from "node:assert/strict";
import { test } from "node:test";

import { fillProviderProfile, personName, photoUrlOf } from "../src/routes/provider-profile.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { ctxFor, recorder, USER } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GOOGLE_PHOTO = "https://lh3.googleusercontent.com/a/abc=s96-c";

const photoFetch = (fetched: Array<string>, res: () => Response = () => new Response(PNG)) =>
  async (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return res();
  };

const setup = (avatar: string | null, res?: () => Response) => {
  const fetched: Array<string> = [];
  const db = recorder((sql): Array<Row> | null => (sql.startsWith("SELECT avatar_key") ? [{ avatar_key: avatar }] : null));
  const images = new MemoryBucket();
  const ctx = ctxFor({ query: db.query, now: () => new Date(), fetch: photoFetch(fetched, res) }, { APP_ENV: "production", PICTURE_UPLOADS: "on", IMAGES: images });
  return { ctx, calls: db.calls, fetched, images };
};

test("personName puts a Korean family name first and an English one last", () => {
  assert.equal(personName("영준", "채"), "채영준");
  assert.equal(personName(" Ada ", "Lovelace"), "Ada Lovelace");
  assert.equal(personName("Ada", undefined), "Ada");
  assert.equal(personName(null, 3), "");
});

test("photoUrlOf accepts only https provider photo hosts and asks Google for a larger photo", () => {
  assert.equal(photoUrlOf(GOOGLE_PHOTO)?.href, "https://lh3.googleusercontent.com/a/abc=s400-c");
  assert.equal(photoUrlOf("https://avatars.githubusercontent.com/u/1?v=4")?.href, "https://avatars.githubusercontent.com/u/1?v=4");
  assert.equal(photoUrlOf("http://lh3.googleusercontent.com/a/abc"), null);
  assert.equal(photoUrlOf("https://evil.example/googleusercontent.com"), null);
  assert.equal(photoUrlOf("https://googleusercontent.com.evil.example/a"), null);
  assert.equal(photoUrlOf("not a url"), null);
  assert.equal(photoUrlOf(null), null);
});

test("fillProviderProfile replaces only the placeholder name", async () => {
  const { ctx, calls } = setup("k");
  await fillProviderProfile(ctx, USER, { name: " 채영준 ", picture: null });
  const update = calls.find((c) => c.sql.startsWith("UPDATE users"));
  assert.ok(update?.sql.includes("display_name = $3"));
  assert.deepEqual(update?.params, [USER, "채영준", "user"]);
});

test("fillProviderProfile skips an empty or placeholder name", async () => {
  for (const name of ["", "  ", "user"]) {
    const { ctx, calls } = setup("k");
    await fillProviderProfile(ctx, USER, { name, picture: null });
    assert.equal(calls.some((c) => c.sql.startsWith("UPDATE users")), false);
  }
});

test("fillProviderProfile stores the provider photo when the profile has none", async () => {
  const { ctx, calls, fetched, images } = setup(null);
  await fillProviderProfile(ctx, USER, { name: "", picture: GOOGLE_PHOTO });
  assert.deepEqual(fetched, ["https://lh3.googleusercontent.com/a/abc=s400-c"]);
  const insert = calls.find((c) => c.sql.startsWith("INSERT INTO upload_images"));
  assert.equal(insert?.params[2], "image/png");
  const key = String(insert?.params[0]);
  assert.match(key, /^[0-9a-f]{32}\.png$/);
  assert.deepEqual(images.objects.get(`images/${key}`)?.bytes, PNG);
  const update = calls.find((c) => c.sql.startsWith("UPDATE profiles"));
  assert.ok(update?.sql.includes("avatar_key IS NULL"));
  assert.deepEqual(update?.params.slice(0, 2), [USER, key]);
});

test("fillProviderProfile keeps a photo the user already has", async () => {
  const { ctx, calls, fetched } = setup("mine.png");
  await fillProviderProfile(ctx, USER, { name: "", picture: GOOGLE_PHOTO });
  assert.deepEqual(fetched, []);
  assert.equal(calls.some((c) => c.sql.startsWith("UPDATE profiles")), false);
});

test("fillProviderProfile ignores a failed or unusable photo download", async () => {
  const responses = [
    () => new Response("nope", { status: 404 }),
    () => new Response("<html>"),
    () => { throw new Error("timeout"); },
  ];
  for (const res of responses) {
    const { ctx, calls } = setup(null, res);
    await fillProviderProfile(ctx, USER, { name: "Ada", picture: GOOGLE_PHOTO });
    assert.equal(calls.some((c) => c.sql.startsWith("INSERT INTO upload_images")), false);
    assert.equal(calls.some((c) => c.sql.startsWith("UPDATE profiles")), false);
    assert.equal(calls.some((c) => c.sql.startsWith("UPDATE users")), true);
  }
});

test("a name or photo that cannot be kept is named in the log, and the sign-in goes on", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const db = recorder((): Array<Row> | null => { throw new Error("secret value"); });
  const ctx = ctxFor({ query: db.query, now: () => new Date(), fetch: photoFetch([]) }, { APP_ENV: "production", PICTURE_UPLOADS: "on", IMAGES: new MemoryBucket() });
  await fillProviderProfile(ctx, USER, { name: "Ada", picture: GOOGLE_PHOTO });
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines.map((line) => line.split(":")[0]), ["sign-in name not kept", "sign-in photo not kept"]);
  assert.equal(lines.join().includes("secret value"), false);
});
