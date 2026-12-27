// From PICTURE_READER_FROM a picture is read before it is kept: the upload route and the photo of a sign-in provider.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import { answerPictureMask } from "../src/picture-check.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { fillProviderProfile } from "../src/routes/provider-profile.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";
import { ctxFor, recorder, USER } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const HEIC = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
const PHOTO = "https://lh3.googleusercontent.com/a/abc=s96-c";

const answers = {
  clean: () => Response.json({ data: { state: "CLEAN", kinds: [] } }),
  number: () => Response.json({ data: { state: "NUMBER", kinds: ["CARD"] } }),
  unsure: () => Response.json({ data: { state: "UNREADABLE", kinds: [] } }),
  busy: () => new Response("{}", { status: 503 }),
  wrong: () => Response.json({ data: { ok: true } }),
  gone: (): Response => { throw new Error("no connection"); },
};
const REFUSED = [
  ["number", 422, "PICTURE_HOLDS_NUMBER"], ["unsure", 422, "PICTURE_NOT_READABLE"], ["busy", 503, "TEMPORARILY_UNAVAILABLE"],
  ["wrong", 503, "TEMPORARILY_UNAVAILABLE"], ["gone", 503, "TEMPORARILY_UNAVAILABLE"],
] as const;
type Answer = keyof typeof answers;

const upload = async (
  reader: string | undefined, answer: Answer, file: File = new File([PNG], "a.png", { type: "image/png" }), language = "ko",
  now = new Date(), uploads: string | undefined = "on",
) => {
  resetLimits();
  const form = new FormData();
  form.set("file", file);
  const request = new Request("https://core.example/api/v1/uploads/images", {
    method: "POST", headers: { authorization: "Bearer t", "idempotency-key": crypto.randomUUID(), "accept-language": language }, body: form,
  });
  const asked: Array<string> = [];
  const bucket = new MemoryBucket();
  const { calls, query } = recorder();
  const res = await handle(request, { APP_ENV: "production", IMAGES: bucket, PICTURE_UPLOADS: uploads, PICTURE_READER_FROM: reader, AI_ORIGIN: "https://ai.test", AI_SHARED_SECRET: "s" }, {
    query, now: () => now, fetch: async (input) => { asked.push(String(input)); return answers[answer](); },
  });
  const body: { error?: { code: string; message: string; details?: unknown } } = await res.json();
  const stored = bucket.objects.size + calls.filter((call) => call.sql.startsWith("INSERT INTO upload_images")).length;
  return { status: res.status, error: body.error, asked, stored };
};

test("a picture the reader calls clean is stored", async () => {
  const out = await upload("2020-01-01", "clean");
  assert.deepEqual([out.status, out.stored, out.asked], [201, 2, ["https://ai.test/internal/image/check"]]);
});

for (const [answer, status, code] of REFUSED) {
  test(`with the answer ${answer} the upload is ${status} ${code} and nothing is stored`, async () => {
    const out = await upload("2020-01-01", answer);
    assert.deepEqual([out.status, out.error?.code, out.stored], [status, code, 0]);
  });
}

test("the refusal names the field, the kinds and the reason in the reader's language", async () => {
  const korean = await upload("2020-01-01", "number");
  assert.deepEqual(korean.error?.details, { field: "file", maskedKinds: ["CARD"] });
  assert.match(korean.error?.message ?? "", /번호를 가리고/);
  assert.match((await upload("2020-01-01", "unsure", undefined, "en")).error?.message ?? "", /sharper JPG or PNG/);
});

test("a HEIC picture is not readable and the reader is not asked", async () => {
  const out = await upload("2020-01-01", "clean", new File([HEIC], "a.heic", { type: "image/heic" }));
  assert.deepEqual([out.status, out.error?.code, out.asked, out.stored], [422, "PICTURE_NOT_READABLE", [], 0]);
});

test("with the reader off nothing is asked and every picture is stored as before", async () => {
  for (const reader of [undefined, "off", "true"]) {
    for (const file of [new File([PNG], "a.png", { type: "image/png" }), new File([HEIC], "a.heic", { type: "image/heic" })]) {
      const out = await upload(reader, "gone", file);
      assert.deepEqual([out.status, out.asked, out.stored], [201, [], 2]);
    }
  }
});

const signIn = async (reader: string | undefined, answer: Answer) => {
  const asked: Array<string> = [];
  const db = recorder((sql): Array<Row> | null => (sql.startsWith("SELECT avatar_key") ? [{ avatar_key: null }] : null));
  const images = new MemoryBucket();
  const ctx = ctxFor({
    query: db.query, now: () => new Date(),
    fetch: async (input) => {
      if (String(input) === "https://ai.test/internal/image/check") {asked.push(String(input)); return answers[answer]();}
      return new Response(PNG);
    },
  }, { APP_ENV: "production", IMAGES: images, PICTURE_UPLOADS: "on", PICTURE_READER_FROM: reader, AI_ORIGIN: "https://ai.test" });
  await fillProviderProfile(ctx, USER, { name: "Ada", picture: PHOTO });
  return { asked: asked.length, stored: images.objects.size, named: db.calls.some((call) => call.sql.startsWith("UPDATE users")) };
};

test("a provider photo is kept only when clean, and the sign-in goes on either way", async () => {
  assert.deepEqual(await signIn("2020-01-01", "clean"), { asked: 1, stored: 1, named: true });
  for (const [answer] of REFUSED) {assert.deepEqual(await signIn("2020-01-01", answer), { asked: 1, stored: 0, named: true }, answer);}
  assert.deepEqual(await signIn(undefined, "number"), { asked: 0, stored: 1, named: true });
});

test("the internal route hands code-api what the AI service answers, and no answer is a 503", async () => {
  const found = { state: "MASKED", kinds: ["CARD"], image: "iVBORw0=" };
  for (const [res, status] of [[() => Response.json({ data: found }), 200], [answers.busy, 503]] as const) {
    const asked: Array<string> = [];
    const request = new Request("https://core.example/api/v1/internal/picture-mask", { method: "POST", body: JSON.stringify({ picture: btoa("x") }) });
    const base = ctxFor({ query: recorder().query, now: () => new Date(), fetch: async (input) => { asked.push(String(input)); return res(); } },
      { APP_ENV: "production", AI_ORIGIN: "https://ai.test" });
    const out = await answerPictureMask({ ...base, request }).then((answer) => answer.status, (error: unknown) => (error instanceof HttpError ? error.status : 0));
    assert.deepEqual([out, asked], [status, ["https://ai.test/internal/image/mask"]]);
  }
});

const BEFORE = new Date("2027-06-01T23:59:55+09:00");
const AFTER = new Date("2027-06-02T00:00:05+09:00");

test("five seconds before the day a picture is not stored when the reader answers 503", async () => {
  const out = await upload("2027-06-02", "busy", undefined, "ko", BEFORE, "on");
  assert.deepEqual([out.status, out.error?.code, out.asked, out.stored], [503, "TEMPORARILY_UNAVAILABLE", ["https://ai.test/internal/image/check"], 0]);
});

test("five seconds after the day a picture is not stored when the reader answers 503", async () => {
  const out = await upload("2027-06-02", "busy", undefined, "ko", AFTER, "");
  assert.deepEqual([out.status, out.error?.code, out.asked, out.stored], [503, "TEMPORARILY_UNAVAILABLE", ["https://ai.test/internal/image/check"], 0]);
});

test("on the day a clean picture is stored", async () => {
  const out = await upload("2027-06-02", "clean", undefined, "ko", AFTER, "on");
  assert.deepEqual([out.status, out.stored, out.asked], [201, 2, ["https://ai.test/internal/image/check"]]);
});

test("the day before, with uploads off, refuses before a read", async () => {
  const out = await upload("2027-06-02", "clean", undefined, "ko", new Date("2027-06-01T12:00:00+09:00"), "");
  assert.deepEqual([out.status, out.error?.code, out.asked, out.stored], [422, "PICTURE_UPLOADS_OFF", [], 0]);
});

test("during the minute before, with uploads off, the entrance stays closed", async () => {
  const out = await upload("2027-06-02", "clean", undefined, "ko", BEFORE, "");
  assert.deepEqual([out.status, out.error?.code, out.asked, out.stored], [422, "PICTURE_UPLOADS_OFF", [], 0]);
});
