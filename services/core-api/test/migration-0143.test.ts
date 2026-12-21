import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0143_notion_connections.sql"), "utf8");

test("migration 0143 creates per-user Notion connections and page selections", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS notion_connections/);
  assert.match(sql, /user_id uuid PRIMARY KEY REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /workspace_id text/);
  assert.match(sql, /notion_bot_id text/);
  assert.match(sql, /access_ciphertext bytea NOT NULL/);
  assert.match(sql, /access_nonce bytea NOT NULL/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS notion_page_selections/);
  assert.match(sql, /page_id text NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(user_id, page_id\)/);
  assert.match(sql, /DROP TABLE IF EXISTS notion_page_selections/);
  assert.match(sql, /DROP TABLE IF EXISTS notion_connections/);
});