import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0125_user_memory_bot_scope.sql",
), "utf8");

test("migration 0125 scopes memories to a Bot and keeps tombstones", () => {
  assert.match(sql, /ADD COLUMN IF NOT EXISTS bot_id uuid REFERENCES bots\(id\) ON DELETE CASCADE/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'fact'/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS user_memory_tombstones/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS user_memories_user_bot_text_key/);
});