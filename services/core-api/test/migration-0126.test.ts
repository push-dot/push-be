import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0126_memory_topics_worker_notes.sql",
), "utf8");

test("migration 0126 adds topic notes and append-only worker notes", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS user_memory_topics/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bot_worker_notes/);
  assert.match(sql, /slug ~ '\^\[a-z0-9\]\[a-z0-9-\]\{0,63\}\$'/);
  assert.match(sql, /char_length\(note\) BETWEEN 1 AND 4000/);
});
