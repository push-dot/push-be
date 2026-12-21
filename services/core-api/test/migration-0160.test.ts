import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0160_suggestion_outcomes.sql",
), "utf8");

test("migration 0160 records suggestion outcomes once per idempotency key", () => {
  assert.match(sql, /-- Revert:\n-- {3}DROP TABLE IF EXISTS suggestion_outcomes;/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS suggestion_outcomes/);
  assert.match(sql, /user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /CHECK \(length\(item_key\) BETWEEN 1 AND 200\)/);
  assert.match(sql, /outcome IN \('accepted', 'started', 'dismissed'\)/);
  assert.match(sql, /idempotency_key text NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(user_id, idempotency_key\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS suggestion_outcomes_user_item_idx\s+ON suggestion_outcomes \(user_id, item_key\)/);
});