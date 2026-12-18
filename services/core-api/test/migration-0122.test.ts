import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0122_user_memory_archive.sql",
), "utf8");

test("migration 0122 archives memories with a nullable archived_at and creates user_memory_events", () => {
  assert.match(sql, /ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS archived_at timestamptz;/);
  assert.doesNotMatch(sql, /archived_at[^;]*NOT NULL/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS user_memory_events \(/);
  assert.match(sql, /memory_id uuid NOT NULL REFERENCES user_memories\(id\) ON DELETE CASCADE/);
});
