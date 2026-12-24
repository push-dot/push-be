import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(
  resolve(import.meta.dirname, "../../../db/migrations/0150_user_memory_decision_kind.sql"),
  "utf8",
);

test("migration 0150 allows decision memories and reverts to the old kind check", () => {
  assert.match(sql, /ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_kind_chk/);
  assert.match(sql, /CHECK \(kind IN \('fact', 'preference', 'rule', 'decision'\)\)/);
  assert.match(sql, /CHECK \(kind IN \('fact', 'preference', 'rule'\)\)/);
});