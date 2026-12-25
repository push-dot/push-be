// The memory routes of core on a migrated Postgres (BILLING_PG_URL): what the bots remember, as the user sees it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg } from '../test-support/bots-pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const remember = async (userId: string, text: string, at: string): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query("INSERT INTO user_memories (id, user_id, text, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)",
    [id, userId, text, at]);
  return id;
};

test("a user lists, corrects and forgets what the bots remember, and nobody else can", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const remote = await remember(user.id, "원격 근무를 원해요", "2026-11-20T01:00:00Z");
  const salary = await remember(user.id, "희망 연봉은 6천만 원 이상", "2026-11-21T01:00:00Z");

  const listed = await db.call(user, "GET", "/me/memories");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.data, [
    {
      id: salary, text: "희망 연봉은 6천만 원 이상", createdAt: "2026-11-21T01:00:00Z", updatedAt: "2026-11-21T01:00:00Z",
      archivedAt: null, sourceConversationId: null, sourceMessageId: null, sourceBotId: null,
    },
    {
      id: remote, text: "원격 근무를 원해요", createdAt: "2026-11-20T01:00:00Z", updatedAt: "2026-11-20T01:00:00Z",
      archivedAt: null, sourceConversationId: null, sourceMessageId: null, sourceBotId: null,
    },
  ]);

  const fixed = await db.call(user, "PATCH", `/me/memories/${remote}`, { text: "  주 2일 재택이면 괜찮아요 " });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.data.text, "주 2일 재택이면 괜찮아요");
  assert.equal((await db.call(user, "PATCH", `/me/memories/${remote}`, { text: "   " })).status, 400);
  assert.equal((await db.call(user, "PATCH", `/me/memories/${remote}`, { text: "가".repeat(301) })).status, 400);

  const stranger = await db.person("PRO");
  assert.deepEqual((await db.call(stranger, "GET", "/me/memories")).body.data, []);
  assert.equal((await db.call(stranger, "PATCH", `/me/memories/${salary}`, { text: "x" })).status, 404);
  assert.equal((await db.call(stranger, "DELETE", `/me/memories/${salary}`)).status, 404);

  assert.equal((await db.call(user, "DELETE", `/me/memories/${salary}`)).status, 204);
  assert.equal((await db.call(user, "DELETE", `/me/memories/${salary}`)).status, 404);
  await remember(stranger.id, "남의 기억", "2026-11-22T01:00:00Z");
  assert.equal((await db.call(user, "DELETE", "/me/memories")).status, 204);
  assert.deepEqual((await db.call(user, "GET", "/me/memories")).body.data, []);
  const left: unknown = (await db.call(stranger, "GET", "/me/memories")).body.data;
  assert.equal(Array.isArray(left) ? left.length : 0, 1, "forgetting everything is one user's rows only");
});

test("an archived memory is still listed, and editing it restores it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const old = await remember(user.id, "재택 근무를 원해요", "2026-11-20T01:00:00Z");
  await db.pg.query("UPDATE user_memories SET archived_at = now() WHERE id = $1", [old]);
  const listed: unknown = (await db.call(user, "GET", "/me/memories")).body.data;
  const archived = Array.isArray(listed) ? listed.find((row: { id: string }) => row.id === old) : undefined;
  assert.ok(archived && typeof archived.archivedAt === "string");
  const fixed = await db.call(user, "PATCH", `/me/memories/${old}`, { text: "재택 근무를 원해요" });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.data.archivedAt, null);
});

test("correcting a memory into one the user already has keeps one row", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const older = await remember(user.id, "원격 근무를 원해요", "2026-11-20T01:00:00Z");
  const kept = await remember(user.id, "재택 근무를 원해요", "2026-11-21T01:00:00Z");
  const merged = await db.call(user, "PATCH", `/me/memories/${older}`, { text: "재택 근무를 원해요" });
  assert.equal(merged.status, 200);
  assert.equal(merged.data.id, kept, "the existing memory answers");
  const left: unknown = (await db.call(user, "GET", "/me/memories")).body.data;
  assert.deepEqual(Array.isArray(left) ? left.map((row: { id: string }) => row.id) : [], [kept]);
  assert.equal((await db.call(user, "PATCH", `/me/memories/${older}`, { text: "x" })).status, 404);
  const spaced = await remember(user.id, "연봉은 6천 이상", "2026-11-22T01:00:00Z");
  const folded = await db.call(user, "PATCH", `/me/memories/${kept}`, { text: " 연봉은   6천  이상 " });
  assert.equal(folded.data.id, spaced, "inner spaces collapse like the AI's remember tool");
});

test("the table refuses a whitespace-only memory and keeps the user's list unchanged", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const kept = await remember(user.id, "원격 근무를 원해요", "2026-11-20T01:00:00Z");
  for (const blank of [" ", "\n\t", "\u3000 "]) {
    await assert.rejects(remember(user.id, blank, "2026-11-21T01:00:00Z"), (error: { code?: string }) => error.code === "23514");
  }
  assert.equal((await db.call(user, "PATCH", `/me/memories/${kept}`, { text: " \n " })).status, 400);
  const left: unknown = (await db.call(user, "GET", "/me/memories")).body.data;
  assert.deepEqual(Array.isArray(left) ? left.map((row: { text: string }) => row.text) : [], ["원격 근무를 원해요"]);
});

const VECTOR = "[" + Array.from({ length: 1024 }, () => "0.1").join(",") + "]";

const pastTurn = async (userId: string, text: string): Promise<string> => {
  const conversation = crypto.randomUUID();
  const message = crypto.randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 't')", [conversation, userId]);
  await db!.pg.query("INSERT INTO messages (id, user_id, conversation_id, role, text) VALUES ($1, $2, $3, 'ASSISTANT', $4)",
    [message, userId, conversation, text]);
  await db!.pg.query(
    "INSERT INTO conversation_memories (id, user_id, conversation_id, message_id, mode, text, embedding, embedding_model) VALUES ($1, $2, $3, $4, 'chat', $5, $6::vector, 'BAAI/bge-m3')",
    [crypto.randomUUID(), userId, conversation, message, text, VECTOR]);
  return conversation;
};

const turnsOf = async (userId: string): Promise<number> =>
  Number((await db!.pg.query("SELECT count(*)::int AS n FROM conversation_memories WHERE user_id = $1", [userId])).rows[0]?.n ?? 0);

test("conversation memory is forgotten by the clear route, by opting out and with its thread, one user at a time", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const stranger = await db.person("PRO");
  assert.equal((await db.call(user, "PUT", "/me/consents", { conversationMemory: true })).status, 200);
  const thread = await pastTurn(user.id, "사용자: 백엔드 공고 찾아줘\nBot: 세 곳을 찾았어요");
  await pastTurn(user.id, "사용자: 이력서 다듬어줘\nBot: 경력 요약을 바꿨어요");
  await pastTurn(stranger.id, "사용자: 남의 대화\nBot: 남의 답");

  assert.equal((await db.call(user, "DELETE", `/conversations/${thread}`)).status, 204);
  assert.equal(await turnsOf(user.id), 1, "deleting a thread deletes its recall copy");

  assert.equal((await db.call(user, "DELETE", "/me/conversation-memories")).status, 204);
  assert.equal(await turnsOf(user.id), 0);
  assert.equal(await turnsOf(stranger.id), 1, "clearing is one user's rows only");
  const marks = await db.pg.query(
    "SELECT conversation_memory_cleared_at IS NOT NULL AS marked FROM user_consents WHERE user_id = $1", [user.id]);
  assert.deepEqual(marks.rows, [{ marked: true }], "a later save of an earlier turn sees the clear");

  await pastTurn(user.id, "사용자: 다시\nBot: 네");
  const off = await db.call(user, "PUT", "/me/consents", { conversationMemory: false });
  assert.equal(off.status, 200);
  const stored = await db.pg.query("SELECT conversation_memory, conversation_memory_version FROM user_consents WHERE user_id = $1", [user.id]);
  assert.deepEqual(stored.rows[0], { conversation_memory: false, conversation_memory_version: "1.0" });
  assert.equal(await turnsOf(user.id), 0, "opting out deletes what was kept");
  assert.equal(await turnsOf(stranger.id), 1);
});

test("a user lists and deletes topic notes, and forgetting everything takes them too", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const stranger = await db.person("FREE");
  const note = async (slug: string, title: string): Promise<string> => {
    const id = crypto.randomUUID();
    await db!.pg.query("INSERT INTO user_memory_topics (id, user_id, slug, title, body) VALUES ($1, $2, $3, $4, '내용')", [id, user.id, slug, title]);
    return id;
  };
  const pay = await note("pay", "연봉");
  await note("place", "근무지");

  const listed = await db.call(user, "GET", "/me/memory-topics");
  assert.equal(listed.status, 200);
  assert.match(JSON.stringify(listed.body.data), /"title":"연봉","body":"내용","botId":null/);
  assert.deepEqual((await db.call(stranger, "GET", "/me/memory-topics")).body.data, []);
  assert.equal((await db.call(stranger, "DELETE", `/me/memory-topics/${pay}`)).status, 404);
  assert.equal((await db.call(user, "DELETE", `/me/memory-topics/${pay}`)).status, 204);
  assert.equal((await db.call(user, "DELETE", `/me/memory-topics/${pay}`)).status, 404);
  assert.equal((await db.call(user, "DELETE", "/me/memories")).status, 204);
  assert.deepEqual((await db.call(user, "GET", "/me/memory-topics")).body.data, []);
});
