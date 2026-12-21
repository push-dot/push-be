import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0149_memory_topic_source.sql"), "utf8");

test("migration 0149 adds memory topic source and norm key columns", () => {
  assert.match(sql, /ALTER TABLE user_memory_topics/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS source_conversation_id uuid/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS source_tool text/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS norm_key text/);
  assert.match(sql, /DROP COLUMN IF EXISTS source_conversation_id/);
  assert.match(sql, /DROP COLUMN IF EXISTS source_tool/);
  assert.match(sql, /DROP COLUMN IF EXISTS norm_key/);
});