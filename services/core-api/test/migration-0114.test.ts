// Runs 0114 on a database at 0113: it refuses while a row still holds bytes without an R2 key, and once
// every row has a key it drops the bytea columns, keeps workspace_files.body and fills missing sizes.
// Needs BILLING_PG_URL with the right to create a database; the scratch database is dropped at the end.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { livePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const DIR = new URL("../../../db/migrations/", import.meta.url);
const TARGET = "0114_drop_file_bytes.sql";

const id = (tail: string): string => `00000000-0000-4000-8000-0000000000${tail}`;

const SEED = `
INSERT INTO users (id, provider, provider_subject, display_name) VALUES ('${id("01")}', 'test', 'mig-0114', 'u1');
INSERT INTO companies (id, name) VALUES ('${id("c1")}', 'Acme');
INSERT INTO conversations (id, user_id, title) VALUES ('${id("a1")}', '${id("01")}', 'chat');
INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, content, object_key) VALUES
  ('${id("b1")}', '${id("01")}', 'cv.pdf', 'application/pdf', 3, 'x', 'p', '\\x010203', 'sources/u/b1');
INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, content, object_key) VALUES
  ('${id("d1")}', '${id("a1")}', '${id("c1")}', 'a.pdf', 'application/pdf', '\\x0102', 'attachments/a1/d1');
INSERT INTO workspace_files (conversation_id, name, body) VALUES ('${id("a1")}', 'resume.md', '# kept');
INSERT INTO material_bin (user_id, kind, id, deleted_at, snapshot) VALUES
  ('${id("01")}', 'file', '${id("b9")}', now(), '{"object_key": "sources/u/b9", "content": "\\\\x01"}');
`;

test("migration 0114 refuses bytes without a key, then drops the bytea columns", async (t) => {
  if (!URL_) {return t.skip("set BILLING_PG_URL to a Postgres that may create a database");}
  const name = `mig0114_${crypto.randomUUID().replaceAll("-", "")}`;
  const asAdmin = async (sql: string): Promise<void> => {
    const admin = await livePg(URL_, 1);
    try {
      await admin.query(sql);
    } finally {
      await admin.close();
    }
  };
  await asAdmin(`CREATE DATABASE ${name}`);
  const scratch = new URL(URL_);
  scratch.pathname = `/${name}`;
  const db = await livePg(scratch.toString(), 1);
  const rows = async (sql: string) => (await db.query(sql)).rows;
  const migration = readFileSync(new URL(TARGET, DIR), "utf8");
  try {
    const earlier = readdirSync(DIR).filter((file) => file.endsWith(".sql") && file < TARGET).sort();
    for (const file of earlier) {await db.query(readFileSync(new URL(file, DIR), "utf8"));}
    await db.query(SEED);

    await db.query(`INSERT INTO upload_images (key, user_id, mime_type, content) VALUES ('k1.png', '${id("01")}', 'image/png', '\\x89')`);
    await assert.rejects(db.query(migration), /upload_images=1.*r2-backfill\.py/);
    assert.equal((await rows("SELECT count(*)::int AS n FROM upload_images WHERE content IS NOT NULL"))[0].n, 1, "nothing was dropped");

    await db.query("UPDATE upload_images SET object_key = 'images/k1.png'");
    await db.query(migration);

    assert.deepEqual(
      await rows(`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'content'
        AND table_name IN ('sources', 'application_files', 'conversation_attachments', 'workspace_files', 'upload_images')`),
      []);
    assert.deepEqual(await rows("SELECT body, object_key FROM workspace_files"), [{ body: "# kept", object_key: null }]);
    assert.deepEqual(await rows("SELECT size FROM conversation_attachments"), [{ size: 2 }]);
    assert.deepEqual(await rows("SELECT size FROM upload_images"), [{ size: "1" }]);
    assert.deepEqual(await rows("SELECT snapshot FROM material_bin"), [{ snapshot: { object_key: "sources/u/b9" } }]);
  } finally {
    await db.close();
    await asAdmin(`DROP DATABASE ${name} WITH (FORCE)`);
  }
});
