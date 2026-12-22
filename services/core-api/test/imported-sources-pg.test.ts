// D-04/D-11: Drive/Notion text is a RAG source, not a user_memory. Disconnecting deletes the
// source and its indexed rag_nodes in one transaction.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { deleteImportedSources, storeImportedSource } from "../src/imported-sources.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const VECTOR = "[" + Array.from({ length: 1024 }, () => "0").join(",") + "]";

test("an imported Drive document stays out of memory and leaves RAG on disconnect", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const now = new Date("2026-12-19T00:00:00Z");
  const sourceId = await storeImportedSource(db.pg.query, {
    userId: user.id,
    provider: "GOOGLE_DRIVE",
    externalId: "drive-file-1",
    title: "이력서",
    text: "원격 근무와 결제 시스템 경력이 있어요 900101-1234567",
    url: "https://drive.google.com/file/d/drive-file-1",
    now,
  });
  const source = await db.pg.query(
    "SELECT origin, external_id, external_url, ocr_text, text_quality FROM sources WHERE id = $1",
    [sourceId]);
  assert.equal(source.rows[0]?.origin, "GOOGLE_DRIVE");
  assert.equal(source.rows[0]?.external_id, "drive-file-1");
  assert.equal(source.rows[0]?.text_quality, "READABLE");
  assert.match(String(source.rows[0]?.ocr_text), /결제 시스템 경력이 있어요 900101-1\*{6}$/);
  assert.equal(
    Number((await db.pg.query("SELECT count(*)::int AS n FROM user_memories WHERE user_id = $1", [user.id])).rows[0]?.n),
    0,
    "imported text never becomes a user_memory",
  );

  const same = await storeImportedSource(db.pg.query, {
    userId: user.id,
    provider: "GOOGLE_DRIVE",
    externalId: "drive-file-1",
    title: "이력서 v2",
    text: "새 본문",
    now,
  });
  assert.equal(same, sourceId, "the same external file updates one source row");
  assert.equal(
    Number((await db.pg.query("SELECT count(*)::int AS n FROM sources WHERE user_id = $1", [user.id])).rows[0]?.n),
    1,
  );

  await db.pg.query(
    `INSERT INTO rag_nodes (id, user_id, source_type, source_id, seq, text, embedding, embedding_model)
     VALUES ($1, $2, 'source', $3, 0, '원격 근무와 결제 시스템 경력', $4::vector, 'test-model')`,
    [crypto.randomUUID(), user.id, sourceId, VECTOR]);
  assert.equal(await deleteImportedSources(db.pg.query, user.id, "GOOGLE_DRIVE"), 1);
  assert.equal(
    Number((await db.pg.query("SELECT count(*)::int AS n FROM sources WHERE user_id = $1", [user.id])).rows[0]?.n),
    0,
  );
  assert.equal(
    Number((await db.pg.query(
      "SELECT count(*)::int AS n FROM rag_nodes WHERE user_id = $1 AND source_id = $2",
      [user.id, sourceId],
    )).rows[0]?.n),
    0,
    "the source delete trigger removes its RAG nodes",
  );
});