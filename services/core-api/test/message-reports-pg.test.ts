// The AI answer report route on a migrated Postgres (BILLING_PG_URL). Sign-in is the dev token, so
// ownership, the unique (user_id, message_id) rule and the note check are the real schema's.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
const reportIds: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (db && reportIds.length > 0) {
    await db.pg.query("DELETE FROM message_reports WHERE id = ANY($1::uuid[])", [reportIds]);
  }
  await db?.close();
});

const companyBot = async (user: Person, company: string): Promise<string> => {
  const postingId = await db!.posting(company);
  const bot = await db!.call(user, "POST", "/bots", { postingId });
  assert.equal(bot.status, 201);
  return String(bot.data.id);
};

const seedMessage = async (userId: string, botId: string): Promise<string> => {
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO conversations (id, user_id, bot_id, title) VALUES ($1::uuid, $2::uuid, $3::uuid, 'report test')",
    [conversationId, userId, botId]);
  await db!.pg.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1::uuid, $2::uuid, $3::uuid, 'ASSISTANT', 'answer')",
    [messageId, userId, conversationId]);
  return messageId;
};

const reportRows = async (userId: string, messageId: string): Promise<Array<Row>> => {
  const result = await db!.pg.query(
    "SELECT id, reason, note FROM message_reports WHERE user_id = $1::uuid AND message_id = $2::uuid",
    [userId, messageId]);
  return result.rows;
};

test("a report of the caller's own bot message is stored with its note", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await companyBot(user, "Report Co");
  const messageId = await seedMessage(user.id, botId);

  const created = await db.call(user, "POST", "/me/message-reports", { messageId, botId, reason: "wrong", note: "not useful" });

  assert.equal(created.status, 201);
  const reportId = String(created.data.id);
  reportIds.push(reportId);
  assert.match(reportId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(await reportRows(user.id, messageId), [{ id: reportId, reason: "wrong", note: "not useful" }]);
});

test("the same report again answers 200 with the first id and writes no second row", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await companyBot(user, "Again Co");
  const messageId = await seedMessage(user.id, botId);
  const body = { messageId, botId, reason: "harmful", note: "unsafe" };

  const first = await db.call(user, "POST", "/me/message-reports", body);
  const again = await db.call(user, "POST", "/me/message-reports", body);

  assert.equal(first.status, 201);
  const reportId = String(first.data.id);
  reportIds.push(reportId);
  assert.deepEqual([again.status, again.data], [200, { id: reportId }]);
  assert.equal((await reportRows(user.id, messageId)).length, 1);
});

test("another user's message and the right message under a wrong bot are 404", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const owner = await db.person("PRO");
  const other = await db.person("PRO");
  const botId = await companyBot(owner, "Owned Co");
  const messageId = await seedMessage(owner.id, botId);

  const foreign = await db.call(other, "POST", "/me/message-reports", { messageId, botId, reason: "harmful" });
  assert.deepEqual([foreign.status, foreign.error?.code], [404, "NOT_FOUND"]);

  const otherBot = await companyBot(owner, "Other Co");
  const wrongBot = await db.call(owner, "POST", "/me/message-reports", { messageId, botId: otherBot, reason: "harmful" });
  assert.deepEqual([wrongBot.status, wrongBot.error?.code], [404, "NOT_FOUND"]);

  assert.deepEqual(await reportRows(owner.id, messageId), []);
  assert.deepEqual(await reportRows(other.id, messageId), []);
});

test("a bad reason, a note over 500 characters and no auth are refused", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await companyBot(user, "Validate Co");
  const messageId = await seedMessage(user.id, botId);

  const spam = await db.call(user, "POST", "/me/message-reports", { messageId, botId, reason: "spam" });
  assert.deepEqual([spam.status, spam.error?.code], [400, "VALIDATION_ERROR"]);

  const longNote = await db.call(user, "POST", "/me/message-reports",
    { messageId, botId, reason: "other", note: "x".repeat(501) });
  assert.deepEqual([longNote.status, longNote.error?.code], [400, "VALIDATION_ERROR"]);

  const missing = await db.call(user, "POST", "/me/message-reports", { botId, reason: "other" });
  assert.deepEqual([missing.status, missing.error?.code], [400, "VALIDATION_ERROR"]);

  const notUuid = await db.call(user, "POST", "/me/message-reports", { messageId: "nope", botId, reason: "other" });
  assert.deepEqual([notUuid.status, notUuid.error?.code], [400, "VALIDATION_ERROR"]);

  const numericNote = await db.call(user, "POST", "/me/message-reports", { messageId, botId, reason: "other", note: 5 });
  assert.deepEqual([numericNote.status, numericNote.error?.code], [400, "VALIDATION_ERROR"]);

  const res = await handle(new Request("https://core.example/api/v1/me/message-reports", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify({ messageId, botId, reason: "wrong" }),
  }), { APP_ENV: "development" }, { query: db.pg.query, transaction: db.pg.transaction, now: () => new Date() });
  assert.equal(res.status, 401);

  assert.deepEqual(await reportRows(user.id, messageId), []);
});