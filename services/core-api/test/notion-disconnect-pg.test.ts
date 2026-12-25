// K-07: disconnect removes the user's Notion connection, page picks, imported sources and their
// rag_nodes even with NOTION_ENABLED off.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { storeImportedSource } from "../src/imported-sources.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const PAGE = "0123456789abcdef0123456789abcdef";
const VECTOR = "[" + Array.from({ length: 1024 }, () => "0").join(",") + "]";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("disconnect deletes the connection, page picks, imported sources and rag_nodes with the flag off", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query(
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at)
     VALUES ($1::uuid, 'workspace', 'bot', decode('AA==', 'base64'), decode('AA==', 'base64'), now())`,
    [user.id]);
  await db.pg.query(
    `INSERT INTO notion_page_selections (user_id, page_id, created_at)
     VALUES ($1::uuid, $2, now()), ($1::uuid, 'fedcba9876543210fedcba9876543210', now())`,
    [user.id, PAGE]);
  const sourceId = await storeImportedSource(db.pg.query, {
    userId: user.id,
    provider: "NOTION",
    externalId: PAGE,
    title: "포트폴리오",
    text: "원격 근무 경험",
    url: null,
    now: new Date("2026-12-19T00:00:00Z"),
  });
  await db.pg.query(
    `INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model)
     VALUES ($1::uuid, $2::uuid, 'source', $3::uuid, 0, '원격 근무 경험', $4::vector, 'test-model')`,
    [crypto.randomUUID(), user.id, sourceId, VECTOR]);

  const res = await db.call(user, "DELETE", "/integrations/notion");
  assert.equal(res.status, 204);

  const count = async (sql: string, params: Array<unknown>): Promise<number> =>
    Number((await db!.pg.query(sql, params)).rows[0]?.n);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM notion_connections WHERE user_id = $1::uuid", [user.id]),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM notion_page_selections WHERE user_id = $1::uuid", [user.id]),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE user_id = $1::uuid AND origin = 'NOTION'", [user.id]),
    0);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM rag_nodes WHERE user_id = $1::uuid AND source_id = $2::uuid", [user.id, sourceId]),
    0,
    "the source delete trigger removes its RAG nodes");

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});

test("disconnect with an unreadable token still deletes the connection and calls no provider", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query(
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at)
     VALUES ($1::uuid, 'workspace', 'bot', decode('AA==', 'base64'), decode('AA==', 'base64'), now())`,
    [user.id]);
  let asked = 0;
  const res = await db.call(user, "DELETE", "/integrations/notion", undefined,
    { fetch: async () => { asked += 1; return new Response(null); } },
    { env: { TOKEN_ENCRYPTION_KEY: "enc-key", NOTION_CLIENT_ID: "client", NOTION_CLIENT_SECRET: "secret" } });
  assert.equal(res.status, 204);
  assert.equal(asked, 0);
  assert.equal((await db.pg.query("SELECT 1 FROM notion_connections WHERE user_id = $1::uuid", [user.id])).rows.length, 0);
  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});
