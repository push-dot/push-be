import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0151_user_links_conversation.sql"), "utf8");

test("migration 0151 adds user_links.conversation_id, its partial index and the backfill", () => {
  assert.match(sql, /ALTER TABLE user_links ADD COLUMN IF NOT EXISTS conversation_id uuid REFERENCES conversations\(id\) ON DELETE SET NULL/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS user_links_conversation_idx ON user_links \(user_id, conversation_id, created_at DESC, id DESC\) WHERE conversation_id IS NOT NULL/);
  assert.match(sql, /UPDATE user_links l SET conversation_id = f\.conversation_id/);
  assert.match(sql, /JOIN messages m ON m\.conversation_id = c\.id AND strpos\(m\.text, x\.url\) > 0/);
});