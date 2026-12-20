// A memory's source message and conversation on a migrated Postgres (BILLING_PG_URL): deleting the
// message or the conversation leaves the memory with a null source.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg } from '../test-support/bots-pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type MemoryRow = {
  id: string;
  sourceConversationId: string | null;
  sourceMessageId: string | null;
  sourceBotId: string | null;
};

// Test data comes from JSON bodies; the round trip types it without an assertion.
const viaJson = <T>(value: unknown): T => {
  const out: T = JSON.parse(JSON.stringify(value) ?? "null");
  return out;
};

const sourceOf = (listed: unknown, id: string): MemoryRow | undefined => {
  const rows = viaJson<Array<MemoryRow>>(Array.isArray(listed) ? listed : []);
  const row = rows.find((item) => item.id === id);
  return row && {
    id: row.id,
    sourceConversationId: row.sourceConversationId,
    sourceMessageId: row.sourceMessageId,
    sourceBotId: row.sourceBotId,
  };
};

test("a memory keeps its source message and conversation until they are deleted", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = crypto.randomUUID();
  const conversation = crypto.randomUUID();
  const message = crypto.randomUUID();
  const memory = crypto.randomUUID();
  await db.pg.query("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')",
    [bot, user.id]);
  await db.pg.query("INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 't', $3)",
    [conversation, user.id, bot]);
  await db.pg.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1, $2, $3, 'USER', '원격 근무를 원해요')",
    [message, user.id, conversation]);
  await db.pg.query(
    "INSERT INTO user_memories (id, user_id, text, source_conversation_id, source_message_id) VALUES ($1, $2, '원격 근무를 원해요', $3, $4)",
    [memory, user.id, conversation, message]);

  const listed = await db.call(user, "GET", "/me/memories");
  assert.equal(listed.status, 200);
  assert.deepEqual(sourceOf(listed.body.data, memory),
    { id: memory, sourceConversationId: conversation, sourceMessageId: message, sourceBotId: bot });

  await db.pg.query("DELETE FROM messages WHERE id = $1", [message]);
  await db.pg.query("DELETE FROM conversations WHERE id = $1", [conversation]);

  const after = await db.call(user, "GET", "/me/memories");
  assert.equal(after.status, 200);
  assert.deepEqual(sourceOf(after.body.data, memory),
    { id: memory, sourceConversationId: null, sourceMessageId: null, sourceBotId: null },
    "the memory stays with a null source");

  await db.pg.query("DELETE FROM user_memories WHERE id = $1", [memory]);
  await db.pg.query("DELETE FROM messages WHERE id = $1", [message]);
  await db.pg.query("DELETE FROM conversations WHERE id = $1", [conversation]);
  await db.pg.query("DELETE FROM bots WHERE id = $1", [bot]);
});
