// Bot-scoped memories on a migrated Postgres (BILLING_PG_URL): one sentence per scope,
// and a user delete leaves a tombstone in the memory's own Bot scope.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { memoryKey, tombstoneHash } from "../src/routes/memories.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SECRET = "test-key";
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const companyBot = async (userId: string, name: string): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO bots (id, user_id, kind, company_name, display_name) VALUES ($1, $2, 'company', $3, $4)",
    [id, userId, name, `${name} Bot`]);
  return id;
};

const insertMemory = async (userId: string, botId: string | null, text: string): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO user_memories (id, user_id, bot_id, text, created_at, updated_at) VALUES ($1, $2, $3, $4, now(), now())",
    [id, userId, botId, text]);
  return id;
};

test("the same sentence can live in public and in two different Bot scopes", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botA = await companyBot(user.id, "A");
  const botB = await companyBot(user.id, "B");
  await insertMemory(user.id, null, "원격 근무를 원해요");
  await insertMemory(user.id, botA, "원격 근무를 원해요");
  await insertMemory(user.id, botB, "원격 근무를 원해요");
  const rows = await db.pg.query("SELECT bot_id FROM user_memories WHERE user_id = $1", [user.id]);
  assert.equal(rows.rowCount, 3);
});

test("deleting a Bot memory leaves a tombstone in that Bot scope", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botA = await companyBot(user.id, "A");
  const id = await insertMemory(user.id, botA, "토스에서 일하고 싶어요.");
  assert.equal((await db.call(user, "DELETE", `/me/memories/${id}`, undefined, {}, { env: { AI_SHARED_SECRET: SECRET } })).status, 204);
  const tomb = await db.pg.query(
    "SELECT bot_id, norm_key, text FROM user_memory_tombstones WHERE user_id = $1", [user.id]);
  assert.equal(tomb.rowCount, 1);
  assert.equal(String(tomb.rows[0]?.bot_id), botA);
  assert.equal(tomb.rows[0]?.norm_key, await tombstoneHash(SECRET, user.id, "토스에서 일하고 싶어"));
  assert.equal(tomb.rows[0]?.text, null, "the wording is gone");
});

test("memoryKey ignores spacing, punctuation and one trailing particle", () => {
  assert.equal(memoryKey("토스에서 일하고 싶어요."), memoryKey("토스에서  일하고 싶어"));
  assert.notEqual(memoryKey("연봉은 6천"), memoryKey("연봉은 7천"));
});

test("the hash of a deleted memory is the same as the AI's", async () => {
  // The same vector is in services/ai/tests/test_memory_bot_scope_pg.py.
  assert.equal(await tombstoneHash(SECRET, "00000000-0000-4000-8000-000000000009", "토스에서 일하고 싶어요."),
    "8c9ebe7b4ce4e61c0a756b6e19189a9fddf4675bf9090a2884d283e0336b12c9");
});
