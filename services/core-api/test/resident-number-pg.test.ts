// An upload whose original held a registration number, as the AI service leaves it. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const upload = async (user: Person, removed: string | null, quality: string, age = "0 minutes"): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(`INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, object_key, text_quality, original_removed, created_at)
    VALUES ($1::uuid, $2::uuid, '이력서.txt', 'text/plain', 4, $1::text, 'db://x', 'sources/' || $1::text, $3, $4, now() - $5::interval)`, [id, user.id, quality, removed, age]);
  return id;
};

test("the file says why its original is gone", { skip }, async () => {
  const user = await db!.person("FREE");
  const [gone, whole] = [await upload(user, "RESIDENT_NUMBER", "READABLE"), await upload(user, null, "READABLE")];
  assert.equal((await db!.call(user, "GET", `/sources/${gone}`)).data.originalRemovedReason, "RESIDENT_NUMBER");
  assert.equal((await db!.call(user, "GET", `/sources/${whole}`)).data.originalRemovedReason, null);
  const renamed = await db!.call(user, "PATCH", `/sources/${gone}`, { fileName: "새 이름.txt" });
  assert.equal(renamed.data.originalRemovedReason, "RESIDENT_NUMBER");
  const listed = JSON.stringify((await db!.call(user, "GET", "/sources")).data);
  assert.match(listed, /"originalRemovedReason":"RESIDENT_NUMBER"/);
  assert.match(listed, /"originalRemovedReason":null/);
});

test("such a file is not sent to a company, nor one that is still being checked", { skip }, async () => {
  const user = await db!.person("FREE");
  const posting = await db!.posting("파일회사");
  const apply = async (sourceIds: Array<string>) => db!.call(user, "POST", `/postings/${posting}/apply`, { sourceIds });
  const [gone, fresh, stuck] = [await upload(user, "RESIDENT_NUMBER", "READABLE"), await upload(user, null, "UNKNOWN"), await upload(user, null, "UNKNOWN", "3 minutes")];

  const refused = await apply([fresh, gone]);
  assert.deepEqual([refused.status, refused.error?.code, refused.error?.details.sourceId], [409, "FILE_ORIGINAL_REMOVED", gone]);
  assert.match(JSON.stringify(refused.body), /민감한 번호를 가린 파일이라 지원서에 넣을 수 없어요/);
  const early = await apply([fresh]);
  assert.deepEqual([early.status, early.error?.code], [409, "FILE_NOT_CHECKED"]);
  assert.equal((await db!.pg.query("SELECT 1 FROM applications WHERE user_id = $1::uuid", [user.id])).rows.length, 0);

  // A file nobody has looked into stays unsent however old it is; a checked one goes.
  const old = await apply([stuck]);
  assert.deepEqual([old.status, old.error?.code], [409, "FILE_NOT_CHECKED"]);
  assert.equal((await apply([await upload(user, null, "READABLE")])).status, 201);
});
