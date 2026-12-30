// The notice at the end of an answer reads the same thread columns as bot_state_v (0068), without joining it.
// The old statement stands here as text and is compared with THREAD in one transaction.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { isJsonObject } from "../src/json.ts";
import type { Json } from "../src/json.ts";
import { THREAD } from "../src/routes/notification-jobs.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

const OLD_THREAD = `SELECT c.bot_id, c.company_id, b.notifications_muted, COALESCE(b.display_name, s.display_name) AS display_name,
    s.last_message_preview, s.card_title, s.unread, COALESCE(us.notify_ai_done, true) AS allowed
  FROM conversations c
  LEFT JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
  LEFT JOIN bot_state_v s ON s.bot_id = b.id
  LEFT JOIN user_settings us ON us.user_id = $2
  WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (c.company_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = c.company_id AND m.user_id = $2)))`;

type ThreadRow = {
  bot_id: string | null;
  company_id: string | null;
  display_name: string | null;
  last_message_preview: string | null;
  card_title: string | null;
  unread: boolean | null;
};

const textOrNull = (value: Json): value is string | null => value === null || typeof value === "string";
const boolOrNull = (value: Json): value is boolean | null => value === null || typeof value === "boolean";
const isThread = (value: unknown): value is ThreadRow => isJsonObject(value)
  && textOrNull(value.bot_id) && textOrNull(value.company_id) && textOrNull(value.display_name)
  && textOrNull(value.last_message_preview) && textOrNull(value.card_title) && boolOrNull(value.unread);

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const at = (n: number) => `2026-10-0${n}T00:00:00.000Z`;

test("the notice reads the same thread row the view does", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const botFor = async (userId: string, deleted = false): Promise<{ botId: string; conversationId: string }> => {
    const botId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    await pg.query(
      "INSERT INTO bots (id, user_id, kind, display_name, deleted_at) VALUES ($1::uuid, $2::uuid, 'push', '모아페이', CASE WHEN $3::boolean THEN now() END)",
      [botId, userId, deleted]);
    await pg.query(
      "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1::uuid, $2::uuid, '봇', $3::uuid)",
      [conversationId, userId, botId]);
    return { botId, conversationId };
  };
  const say = async (userId: string, conversationId: string, role: string, text: string, when: string) => {
    await pg.query(
      "INSERT INTO messages (id, user_id, conversation_id, role, text, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::timestamptz)",
      [crypto.randomUUID(), userId, conversationId, role, text, when]);
  };
  const card = async (userId: string, conversationId: string, title: string, when: string, expires: string | null) => {
    const id = crypto.randomUUID();
    await pg.query(
      `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, created_at, expires_at)
       VALUES ($1::uuid, $2::uuid, 'TOOL_ACTION', $1::uuid, 'h', 'PENDING', $3::uuid, $4, $5::timestamptz, $6::timestamptz)`,
      [id, userId, conversationId, title, when, expires]);
  };
  const jobs = async (userId: string, conversationId: string, count: number, status = "QUEUED", start = 0) => {
    for (let i = 0; i < count; i += 1) {
      await pg.query(
        `INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, created_at)
         VALUES ($1::uuid, 'chat', 'q:chat', $2::uuid, $3, 3, '{}', $4::uuid, $5::timestamptz)`,
        [crypto.randomUUID(), userId, status, conversationId, at(start + i + 1)]);
    }
  };
  const same = async (conversationId: string, userId: string): Promise<ThreadRow> => {
    const row = await pg.transaction!(async (q) => (await q(
      `SELECT row_to_json(o) AS old_row, row_to_json(n) AS new_row FROM (${OLD_THREAD}) o FULL OUTER JOIN (${THREAD}) n ON true`,
      [conversationId, userId])).rows[0]);
    assert.ok(row !== undefined && isThread(row.new_row));
    assert.deepEqual(row.new_row, row.old_row, conversationId);
    return row.new_row;
  };

  const quiet = await db.person("PRO");
  const quietThread = await botFor(quiet.id);
  const long = `${"답".repeat(80)}끝`;
  await say(quiet.id, quietThread.conversationId, "ASSISTANT", "오래된 답", at(1));
  await say(quiet.id, quietThread.conversationId, "USER", long, at(2));
  const quietRow = await same(quietThread.conversationId, quiet.id);
  assert.equal(quietRow.last_message_preview, long.slice(0, 140));
  assert.equal(quietRow.card_title, null);
  assert.equal(quietRow.unread, true);
  assert.equal(quietRow.display_name, "모아페이");

  for (const [count, status] of [[2, "QUEUED"], [3, "QUEUED"], [1, "RUNNING"]] as const) {
    const user = await db.person("PRO");
    const made = await botFor(user.id);
    await say(user.id, made.conversationId, "ASSISTANT", "답", at(1));
    await jobs(user.id, made.conversationId, count, status);
    const row = await same(made.conversationId, user.id);
    assert.equal(row.last_message_preview, "답");
    assert.equal(row.unread, true);
  }

  const crowded = await db.person("PRO");
  const home = await botFor(crowded.id);
  await jobs(crowded.id, home.conversationId, 1);
  await say(crowded.id, home.conversationId, "ASSISTANT", "이번 답", at(2));
  await jobs(crowded.id, home.conversationId, 1, "QUEUED", 2);
  const crowdedRow = await same(home.conversationId, crowded.id);
  assert.equal(crowdedRow.last_message_preview, "이번 답");

  const gone = await db.person("PRO");
  const dead = await botFor(gone.id, true);
  await say(gone.id, dead.conversationId, "ASSISTANT", "지워진 답", at(1));
  const deadRow = await same(dead.conversationId, gone.id);
  assert.equal(deadRow.bot_id, dead.botId);
  assert.equal(deadRow.display_name, null);
  assert.equal(deadRow.last_message_preview, null);
  assert.equal(deadRow.card_title, null);
  assert.equal(deadRow.unread, null);

  const webUser = await db.person("PRO");
  const web = crypto.randomUUID();
  await pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, '웹')", [web, webUser.id]);
  await say(webUser.id, web, "ASSISTANT", "웹 답", at(1));
  const webRow = await same(web, webUser.id);
  assert.equal(webRow.bot_id, null);
  assert.equal(webRow.last_message_preview, null);
  assert.equal(webRow.unread, null);

  const boss = await db.employer("누리클라우드", `nuri-${crypto.randomUUID()}@test.example`);
  const company = crypto.randomUUID();
  await pg.query(
    "INSERT INTO conversations (id, user_id, company_id, title) VALUES ($1::uuid, $2::uuid, $3::uuid, '회사')",
    [company, boss.id, boss.companyId]);
  await say(boss.id, company, "ASSISTANT", "회사 답", at(1));
  const companyRow = await same(company, boss.id);
  assert.equal(companyRow.company_id, boss.companyId);
  assert.equal(companyRow.last_message_preview, null);
  assert.equal(companyRow.card_title, null);
  assert.equal(companyRow.unread, null);

  const asking = await db.person("PRO");
  const ask = await botFor(asking.id);
  await say(asking.id, ask.conversationId, "ASSISTANT", "답을 적을게요", at(1));
  await card(asking.id, ask.conversationId, "이 변경을 이력서에 반영할까요?", at(2), null);
  const askRow = await same(ask.conversationId, asking.id);
  assert.equal(askRow.card_title, "이 변경을 이력서에 반영할까요?");
  assert.equal(askRow.unread, true);

  const late = await db.person("PRO");
  const expired = await botFor(late.id);
  await say(late.id, expired.conversationId, "ASSISTANT", "지난 답", at(1));
  await card(late.id, expired.conversationId, "시간이 지난 카드", at(2), "2000-01-01T00:00:00.000Z");
  const lateRow = await same(expired.conversationId, late.id);
  assert.equal(lateRow.card_title, null);
  assert.equal(lateRow.unread, true);
  assert.equal(lateRow.last_message_preview, "지난 답");

  const read = async (user: Person, readAt: string) => {
    const made = await botFor(user.id);
    await say(user.id, made.conversationId, "ASSISTANT", "읽은 답", at(2));
    await pg.query(
      "INSERT INTO bot_read_markers (user_id, bot_id, read_at) VALUES ($1::uuid, $2::uuid, $3::timestamptz)",
      [user.id, made.botId, readAt]);
    return same(made.conversationId, user.id);
  };
  assert.equal((await read(await db.person("PRO"), at(3))).unread, false);
  assert.equal((await read(await db.person("PRO"), at(1))).unread, true);
});
