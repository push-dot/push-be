// An attached picture where the picture reader runs: as sent, painted, or refused. And nothing else when it does not.
import assert from "node:assert/strict";
import { test } from "node:test";

import { storeUpload } from "../src/attachments.ts";
import { pictureReaderDue } from "../src/picture-from.ts";
import type { PictureCheck } from "../src/core-runs.ts";
import { HttpError } from "../src/http.ts";
import { MemoryStore } from "../src/store.ts";
import { MemoryBucket } from "./memory-bucket.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const PAINTED = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);

const attach = async (check?: (picture: Uint8Array) => Promise<PictureCheck>) => {
  const form = new FormData();
  form.set("file", new File([PNG], "id.jpeg", { type: "image/png" }));
  const request = new Request("https://x.test", { method: "POST", body: form });
  const [store, bucket] = [new MemoryStore(), new MemoryBucket()];
  const result = await storeUpload(store, bucket, USER, new Uint8Array(await request.arrayBuffer()), request.headers.get("content-type") ?? "",
    new Date(), () => Promise.reject(new Error("no PDF")), "en", check).then((row) => ({ row, error: undefined }), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    return { row: undefined, error };
  });
  return { ...result, kept: [...bucket.objects.values()].map((object) => object.bytes) };
};

const answers = (state: PictureCheck["state"], image: Uint8Array | null = null) => async () => ({ state, image, kinds: state === "CLEAN" ? [] : ["CARD" as const] });

test("a clean picture is kept as sent", async () => {
  const out = await attach(answers("CLEAN"));
  assert.deepEqual([out.kept, out.row?.name, out.row?.maskedKinds], [[PNG], "id.jpeg", []]);
});

test("a painted picture is kept in place of the one sent", async () => {
  const out = await attach(answers("MASKED", PAINTED));
  assert.deepEqual([out.kept, out.row?.name, out.row?.mediaType, out.row?.maskedKinds], [[PAINTED], "id.png", "image/png", ["CARD"]]);
  assert.equal(out.row?.originalRemovedReason, "SENSITIVE_NUMBER");
});

test("a number that stays, or a picture that cannot be read, is refused and nothing is kept", async () => {
  for (const [state, code] of [["NUMBER", "PICTURE_HOLDS_NUMBER"], ["UNREADABLE", "PICTURE_NOT_READABLE"]] as const) {
    const out = await attach(answers(state));
    assert.deepEqual([out.error?.status, out.error?.code, out.kept], [422, code, []]);
  }
});

test("without an answer nothing is kept", async () => {
  const out = await attach(() => Promise.reject(new HttpError(503, "TEMPORARILY_UNAVAILABLE", "no answer")));
  assert.deepEqual([out.error?.status, out.kept], [503, []]);
});

test("where no reader runs a picture is kept as sent", async () => {
  assert.deepEqual((await attach()).kept, [PNG]);
});

const DAY = new Date("2026-12-27T12:00:00+09:00");

test("the three dates: kept unread, kept or refused as the reader says, or not checked", async () => {
  assert.equal(pictureReaderDue("", DAY), false);
  assert.equal(pictureReaderDue(undefined, DAY), false);
  assert.deepEqual((await attach()).kept, [PNG]);

  assert.equal(pictureReaderDue("2020-01-01", DAY), true);
  assert.deepEqual((await attach(answers("CLEAN"))).kept, [PNG]);
  assert.deepEqual((await attach(answers("MASKED", PAINTED))).kept, [PAINTED]);
  assert.equal((await attach(answers("NUMBER"))).error?.code, "PICTURE_HOLDS_NUMBER");
  assert.equal((await attach(answers("UNREADABLE"))).error?.code, "PICTURE_NOT_READABLE");

  const down = await attach(() => Promise.reject(new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the picture could not be checked right now")));
  assert.deepEqual([down.error?.status, down.error?.code, down.kept], [503, "TEMPORARILY_UNAVAILABLE", []]);
});
