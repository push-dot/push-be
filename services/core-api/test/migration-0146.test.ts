import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0146_code_session_outcome.sql"), "utf8");

test("migration 0146 adds the last run outcome and end time to code sessions", () => {
  assert.match(sql, /ALTER TABLE code\.code_sessions ADD COLUMN IF NOT EXISTS last_outcome text CHECK \(last_outcome IN \('succeeded','interrupted','cancelled','failed'\)\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS ended_at timestamptz/);
  assert.match(sql, /ALTER TABLE code\.code_sessions DROP COLUMN IF EXISTS ended_at, DROP COLUMN IF EXISTS last_outcome/);
});