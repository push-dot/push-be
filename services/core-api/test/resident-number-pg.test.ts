import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { purgeFiles } from "../src/files.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const MASKED = "이름 홍길동\n900101-1******";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

/** An uploaded PDF as the ingest job leaves it: the original in the bucket, its masked text in the row. */
const upload = async (user: Person, files: MemoryBucket, sha: string, state = "FOUND"): Promise<string> => {
  const id = crypto.randomUUID();
  const key = `sources/${user.id}/sha256/${sha}`;
  await files.put(key, new TextEncoder().encode("%PDF"));
  await db!.pg.query(`INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key, text_quality, ocr_text, resident_number, page_count)
    VALUES ($1::uuid, $2::uuid, '이력서.pdf', 'application/pdf', 4, $3, 'db://x', $4, 'READABLE', $5, $6, 1)`, [id, user.id, sha, key, state === "NONE" ? null : MASKED, state]);
  return id;
};

const answer = async (user: Person, files: MemoryBucket, id: string, original: string) =>
  db!.call(user, "POST", `/sources/${id}/resident-number`, { original }, {}, { env: { FILES: files } });

test("deleting the original leaves its masked text under the same id, for every copy of the file", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  const files = new MemoryBucket();
  const sha = crypto.randomUUID();
  const [id, copy] = [await upload(user, files, sha), await upload(user, files, sha, "KEPT")];
  assert.equal((await db!.call(user, "GET", `/sources/${id}`)).data.residentNumberFound, true);
  assert.equal((await db!.call(user, "GET", `/sources/${copy}`)).data.residentNumberFound, false);

  const done = await answer(user, files, id, "DELETE");
  assert.equal(done.status, 200);
  assert.deepEqual([done.data.id, done.data.fileName, done.data.mimeType, done.data.residentNumberFound], [id, "이력서.txt", "text/plain", false]);
  const rows = (await db!.pg.query("SELECT object_key, size::int AS size, ocr_text, resident_number FROM sources WHERE user_id = $1", [user.id])).rows;
  assert.equal(new Set(rows.map((row) => row.object_key)).size, 1, "the copy no longer points at the original either");
  assert.deepEqual([rows[0]?.ocr_text, rows[0]?.resident_number, rows[0]?.size], [null, "NONE", new TextEncoder().encode(MASKED).length]);

  await purgeFiles(db!.pg.query, { files }, new Date(Date.now() + 60 * 60 * 1000));
  assert.equal(await files.get(`sources/${user.id}/sha256/${sha}`), null);
  const kept = await files.get(String(rows[0]?.object_key));
  assert.equal(new TextDecoder().decode(await kept!.arrayBuffer()), MASKED);
  assert.equal((await answer(user, files, id, "DELETE")).status, 409);
});

test("keeping the original ends the question, and the user may still delete it later", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  const files = new MemoryBucket();
  const id = await upload(user, files, crypto.randomUUID());
  assert.equal((await answer(user, files, id, "KEEP")).data.residentNumberFound, false);
  assert.equal((await db!.call(user, "GET", `/sources/${id}`)).data.mimeType, "application/pdf");
  assert.equal((await answer(user, files, id, "DELETE")).data.mimeType, "text/plain");
});

test("only the owner answers, only where something was found, and only KEEP or DELETE", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  const files = new MemoryBucket();
  const id = await upload(user, files, crypto.randomUUID());
  assert.equal((await answer(await db!.person("FREE"), files, id, "DELETE")).status, 404);
  assert.equal((await answer(user, files, id, "MASK")).status, 400);
  assert.equal((await answer(user, files, await upload(user, files, crypto.randomUUID(), "NONE"), "DELETE")).status, 409);
});
