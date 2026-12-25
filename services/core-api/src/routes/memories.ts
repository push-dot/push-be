import { hmacSha256Hex } from "../crypto.ts";
import { errorInfo, isUnique, one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, data, fieldError, noContent, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { forbidExtra } from "./conversations.ts";
import { readObject, textOf } from "./recruiting-shared.ts";

export const MEMORY_MAX = 300;
// Deadlock and serialization failures: two crossed edits, retryable by the user.
const CONTENDED = new Set(["40P01", "40001"]);
const LIST_LIMIT = 200;

const COLS = "id, text, created_at, updated_at, archived_at, source_conversation_id, source_message_id, (SELECT c.bot_id FROM conversations c WHERE c.id = user_memories.source_conversation_id) AS source_bot_id";
const LIST = `SELECT ${COLS} FROM user_memories WHERE user_id = $1 ORDER BY updated_at DESC, id LIMIT ${LIST_LIMIT}`;
// Correcting a memory into one the user already has in the same Bot scope (public or one Bot)
// folds this row into that one. Both rows are locked in id order first; a target deleted or
// renamed meanwhile drops out, and this row is renamed instead.
const UPDATE = `WITH target AS (
    SELECT id, bot_id FROM user_memories
    WHERE id = $1 AND user_id = $2 AND ($5::timestamptz IS NULL OR updated_at = $5::timestamptz)
  ), locked AS (
    SELECT m.id, m.text FROM user_memories m JOIN target t ON true
    WHERE m.user_id = $2 AND (m.id = t.id OR (m.text = $3 AND m.bot_id IS NOT DISTINCT FROM t.bot_id))
    ORDER BY m.id FOR UPDATE
  ), own AS (SELECT id FROM locked WHERE id = $1),
  dup AS (SELECT id FROM locked WHERE id <> $1 AND text = $3 AND EXISTS (SELECT 1 FROM own)),
  gone AS (DELETE FROM user_memories WHERE id = $1 AND user_id = $2 AND EXISTS (SELECT 1 FROM dup) RETURNING id),
  kept AS (UPDATE user_memories SET updated_at = $4, archived_at = NULL WHERE id = (SELECT id FROM dup) AND EXISTS (SELECT 1 FROM gone) RETURNING ${COLS}),
  changed AS (UPDATE user_memories SET text = $3, updated_at = $4, archived_at = NULL
    WHERE id = $1 AND user_id = $2 AND EXISTS (SELECT 1 FROM own) AND NOT EXISTS (SELECT 1 FROM dup) RETURNING ${COLS})
  SELECT * FROM kept UNION ALL SELECT * FROM changed`;
const CURRENT = `SELECT ${COLS} FROM user_memories WHERE id = $1 AND user_id = $2`;
// The same sentence again is no change. A stale expectedUpdatedAt finds no row here and conflicts below.
const UNCHANGED = `SELECT ${COLS} FROM user_memories
  WHERE id = $1 AND user_id = $2 AND text = $3 AND archived_at IS NULL AND ($4::timestamptz IS NULL OR updated_at = $4::timestamptz)`;
const DELETE = "DELETE FROM user_memories WHERE id = $1 AND user_id = $2 RETURNING id, bot_id, text";
const CLEAR = "DELETE FROM user_memories WHERE user_id = $1 RETURNING bot_id, text";
const CLEAR_CONVERSATIONS = "DELETE FROM conversation_memories WHERE user_id = $1";
// The AI saves a missed turn later only if it finished after this (ai conversation_memory.py).
const MARK_CLEARED = "UPDATE user_consents SET conversation_memory_cleared_at = now() WHERE user_id = $1";
const LIST_TOPICS = `SELECT id, title, body, bot_id, created_at, updated_at FROM user_memory_topics WHERE user_id = $1 ORDER BY updated_at DESC, id LIMIT ${LIST_LIMIT}`;
const DELETE_TOPIC = "DELETE FROM user_memory_topics WHERE id = $1 AND user_id = $2 RETURNING id";
const CLEAR_TOPICS = "DELETE FROM user_memory_topics WHERE user_id = $1";
const INSERT_EVENT = "INSERT INTO user_memory_events (user_id, memory_id, kind, text) VALUES ($1, $2, 'updated', $3)";

const memoryDto = (row: Row): JsonObject => ({
  id: String(row.id),
  text: String(row.text),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
  archivedAt: row.archived_at ? ts(row.archived_at) : null,
  sourceConversationId: row.source_conversation_id ? String(row.source_conversation_id) : null,
  sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
  sourceBotId: row.source_bot_id ? String(row.source_bot_id) : null,
});

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const conflict = (current: JsonObject): HttpError =>
  new HttpError(409, "CONFLICT", "the memory changed meanwhile, try again", { current, memory: current });
const inTransaction = (ctx: Ctx) => ctx.deps.transaction ?? (<T,>(work: (q: Query) => Promise<T>): Promise<T> => work(ctx.deps.query));

// Same normalization as the AI's _key: width/case/space/punctuation and a trailing particle do not
// count.
const PARTICLES = ["에서는", "에서", "으로", "에게", "한테", "은", "는", "이", "가", "을", "를", "에", "도", "로", "요"];
export const memoryKey = (text: string): string => {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.map((word) => {
    for (const particle of PARTICLES) {
      if (word.endsWith(particle) && word.length > particle.length + 1) {
        return word.slice(0, -particle.length);
      }
    }
    return word;
  }).join("");
};

// What stays of a deleted memory: a keyed hash, the same as the AI's tombstone_hash. Without the key (local runs) nothing stays.
export const tombstoneHash = async (secret: string, userId: string, text: string): Promise<string> =>
  hmacSha256Hex(secret, new TextEncoder().encode(`memory:${userId}:${memoryKey(text)}`));

const rememberTombstones = async (ctx: Ctx, q: Query, rows: Array<Row>): Promise<void> => {
  const secret = (ctx.env.AI_SHARED_SECRET ?? "").trim();
  if (!secret) {return;}
  for (const row of rows) {
    await query(q, "INSERT INTO user_memory_tombstones (user_id, bot_id, norm_key) VALUES ($1, $2, $3)",
      [ctx.user.id, row.bot_id ?? null, await tombstoneHash(secret, ctx.user.id, String(row.text))]);
  }
};

const listMemories = async (ctx: Ctx): Promise<Response> => {
  const rows = await query(ctx.deps.query, LIST, [ctx.user.id]);
  return data(200, rows.rows.map(memoryDto), ctx.rid);
};

const patchMemory = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  forbidExtra(body, ["text", "expectedUpdatedAt"]);
  // Collapsed like the AI's remember tool, so the same sentence is the same row.
  const text = textOf(body.text, "text", 1, MEMORY_MAX).trim().split(/\s+/).join(" ");
  if (!text) {throw fieldError("text", "must not be blank");}
  const expectedRaw = body.expectedUpdatedAt;
  if (expectedRaw !== undefined && typeof expectedRaw !== "string") {
    throw fieldError("expectedUpdatedAt", "must be an RFC3339 timestamp");
  }
  const expected = expectedRaw === undefined ? null : expectedRaw;
  try {
    const row = await inTransaction(ctx)(async (q) => {
      const same = await one(q, UNCHANGED, [id, ctx.user.id, text, expected]);
      if (same) {return same;}
      const updated = await query(q, UPDATE, [id, ctx.user.id, text, ctx.now.toISOString(), expected]);
      const row = updated.rows[0];
      if (!row) {
        const current = await one(q, CURRENT, [id, ctx.user.id]);
        if (!current) {throw notFound();}
        throw conflict(memoryDto(current));
      }
      await query(q, INSERT_EVENT, [ctx.user.id, row.id, text]);
      return row;
    });
    return data(200, memoryDto(row), ctx.rid);
  } catch (error) {
    // A concurrent edit wrote the same text between the read and the write.
    if (isUnique(error) || CONTENDED.has(String(errorInfo(error)?.code ?? ""))) {
      throw new HttpError(409, "CONFLICT", "the memory changed meanwhile, try again");
    }
    throw error;
  }
};

const deleteMemory = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const gone = await inTransaction(ctx)(async (q) => {
    const deleted = await query(q, DELETE, [id, ctx.user.id]);
    const row = deleted.rows[0];
    if (!row) {return false;}
    await rememberTombstones(ctx, q, [row]);
    return true;
  });
  if (!gone) {throw notFound();}
  return noContent(ctx.rid);
};

const clearMemories = async (ctx: Ctx): Promise<Response> => {
  await inTransaction(ctx)(async (q) => {
    const deleted = await query(q, CLEAR, [ctx.user.id]);
    await rememberTombstones(ctx, q, deleted.rows);
    await query(q, CLEAR_TOPICS, [ctx.user.id]);
  });
  return noContent(ctx.rid);
};

const listTopics = async (ctx: Ctx): Promise<Response> => {
  const rows = await query(ctx.deps.query, LIST_TOPICS, [ctx.user.id]);
  return data(200, rows.rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    body: String(row.body),
    botId: row.bot_id ? String(row.bot_id) : null,
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  })), ctx.rid);
};

const deleteTopic = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  if (!(await one(ctx.deps.query, DELETE_TOPIC, [requireUuid(idRaw, "id"), ctx.user.id]))) {throw notFound();}
  return noContent(ctx.rid);
};

const clearConversationMemories = async (ctx: Ctx): Promise<Response> => {
  // The mark first: it waits for a save that holds the consent row, and the delete then takes that row too.
  await inTransaction(ctx)(async (q) => {
    await query(q, MARK_CLEARED, [ctx.user.id]);
    await query(q, CLEAR_CONVERSATIONS, [ctx.user.id]);
  });
  return noContent(ctx.rid);
};

export const dispatchMemories = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/me/memories" && method === "GET") {return listMemories(ctx);}
  if (path === "/api/v1/me/memories" && method === "DELETE") {return clearMemories(ctx);}
  if (path === "/api/v1/me/conversation-memories" && method === "DELETE") {return clearConversationMemories(ctx);}
  if (path === "/api/v1/me/memory-topics" && method === "GET") {return listTopics(ctx);}
  const topic = path.match(/^\/api\/v1\/me\/memory-topics\/([^/]+)$/);
  if (topic && method === "DELETE") {return deleteTopic(ctx, topic[1]);}
  const item = path.match(/^\/api\/v1\/me\/memories\/([^/]+)$/);
  if (item && method === "PATCH") {return patchMemory(ctx, item[1]);}
  if (item && method === "DELETE") {return deleteMemory(ctx, item[1]);}
  return null;
};