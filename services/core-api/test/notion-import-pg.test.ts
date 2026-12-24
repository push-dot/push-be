import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { masterKey } from "../src/crypto.ts";
import { seal } from "../src/token-seal.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const MASTER = "notion-pg-master";
const PAGE = "01234567-89ab-cdef-0123-456789abcdef";
const OTHER = "fedcba98-7654-3210-fedc-ba9876543210";
const VECTOR = "[" + Array.from({ length: 1024 }, () => "0").join(",") + "]";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("reimport replaces the source text and index, and removing one page keeps the other", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = await masterKey(MASTER);
  const access = await seal(key, "access-token", user.id, "notion");
  await db.call(user, "PUT", "/me/consents/connections/notion", { version: "1.0", language: "ko" });
  await db.pg.query(
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at)
     VALUES ($1::uuid, 'workspace', 'bot', decode($2, 'base64'), decode($3, 'base64'), now())`,
    [user.id, access.ct, access.nonce]);
  await db.pg.query(
    "INSERT INTO notion_page_selections (user_id, page_id, created_at) VALUES ($1::uuid, $2, now()), ($1::uuid, $3, now())",
    [user.id, PAGE, OTHER]);
  const sourceId = crypto.randomUUID();
  await db.pg.query(
    `INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, origin, created_at, ocr_text, text_quality, external_id)
     VALUES ($1::uuid, $2::uuid, '옛 제목', 'text/plain', 1, 'old', 'notion://old', 'STORED', 'NOTION', now(), '옛 본문', 'READABLE', $3)`,
    [sourceId, user.id, PAGE]);
  await db.pg.query(
    `INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model)
     VALUES ($1::uuid, $2::uuid, 'source', $3::uuid, 0, '옛 본문', $4::vector, 'test-model')`,
    [crypto.randomUUID(), user.id, sourceId, VECTOR]);

  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === `/v1/pages/${PAGE}`) {
      return Response.json({
        url: `https://notion.so/${PAGE}`,
        properties: { Name: { type: "title", title: [{ plain_text: "새 제목" }] } },
      });
    }
    if (url.pathname === `/v1/blocks/${PAGE}/children`) {
      return Response.json({
        results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "새 본문" }] } }],
        has_more: false,
      });
    }
    return new Response("{}", { status: 404 });
  };
  const env = {
    NOTION_ENABLED: "true",
    NOTION_CLIENT_ID: "client",
    NOTION_CLIENT_SECRET: "secret",
    TOKEN_ENCRYPTION_KEY: MASTER,
  };
  // As the Bot: the headers of the AI service, so both calls go through the act-as allow-list.
  const secret = "notion-pg-internal";
  const asBot = { env: { ...env, INTERNAL_API_SECRET: secret }, headers: { "x-push-internal-secret": secret, "x-push-act-as": user.id } };
  const listed = await db.call(user, "GET", "/integrations/notion/pages", undefined, {}, asBot);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.data.pages, [{ id: PAGE, title: "옛 제목" }, { id: OTHER, title: "" }], "a page not imported yet has no title");
  const imported = await db.call(user, "POST", "/integrations/notion/import", { pageId: PAGE }, { fetch: fetchImpl }, asBot);
  assert.equal(imported.status, 200);
  assert.equal(imported.data.sourceId, sourceId);
  assert.equal(imported.data.text, "새 본문");

  const count = async (sql: string, params: Array<unknown>): Promise<number> =>
    Number((await db!.pg.query(sql, params)).rows[0]?.n);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE user_id = $1::uuid AND origin = 'NOTION'", [user.id]),
    1,
    "the same page keeps one source",
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE id = $1::uuid AND ocr_text = '새 본문'", [sourceId]),
    1,
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM rag_nodes WHERE source_id = $1::uuid", [sourceId]),
    0,
    "the old index rows are deleted in the import transaction",
  );

  const otherSource = crypto.randomUUID();
  await db.pg.query(
    `INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, origin, created_at, ocr_text, text_quality, external_id)
     VALUES ($1::uuid, $2::uuid, '다른 페이지', 'text/plain', 1, 'other', 'notion://other', 'STORED', 'NOTION', now(), '다른 본문', 'READABLE', $3)`,
    [otherSource, user.id, OTHER]);
  const removed = await db.call(
    user,
    "DELETE",
    `/integrations/notion/pages/${PAGE.replaceAll("-", "")}`,
    undefined,
    {},
    { env },
  );
  assert.equal(removed.status, 204);
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE id = $1::uuid", [sourceId]),
    0,
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM sources WHERE id = $1::uuid", [otherSource]),
    1,
    "the other page stays",
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM notion_page_selections WHERE user_id = $1::uuid AND page_id = $2", [user.id, PAGE]),
    0,
  );
  assert.equal(
    await count("SELECT count(*)::int AS n FROM notion_connections WHERE user_id = $1::uuid", [user.id]),
    1,
    "the connection stays",
  );

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});
