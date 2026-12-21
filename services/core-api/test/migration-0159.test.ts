import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0159_notice_schedule.sql"), "utf8");

test("migration 0159 schedules, revises and withdraws notices without deleting sends", () => {
  assert.match(sql, /ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS publish_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz/);
  assert.match(sql, /ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 1/);
  assert.match(sql, /ALTER TABLE notice_broadcasts ADD COLUMN IF NOT EXISTS payload jsonb/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS notice_broadcasts_due_idx\s+ON notice_broadcasts \(publish_at\) WHERE finished_at IS NULL AND withdrawn_at IS NULL/);
  assert.match(sql, /-- Revert:/);
  assert.doesNotMatch(sql, /DROP TABLE/);
});