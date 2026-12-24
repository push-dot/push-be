import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0152_bot_wakeups_proposed.sql"), "utf8");

test("migration 0152 admits proposed wakeups and the CANCELED status, with its two indexes", () => {
  assert.match(sql, /ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS bot_wakeups_source_chk/);
  assert.match(sql, /ADD CONSTRAINT bot_wakeups_source_chk CHECK \(source IN \('routine', 'event', 'proposed'\)\)/);
  assert.match(sql, /ALTER TABLE bot_wakeups DROP CONSTRAINT IF EXISTS bot_wakeups_status_chk/);
  assert.match(sql, /ADD CONSTRAINT bot_wakeups_status_chk CHECK \(status IN \('QUEUED', 'RUNNING', 'DONE', 'SKIPPED', 'FAILED', 'CANCELED'\)\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS bot_wakeups_proposed_due_idx ON bot_wakeups \(scheduled_for\) WHERE source = 'proposed' AND status = 'QUEUED'/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS bot_wakeups_proposed_user_idx ON bot_wakeups \(user_id, created_at\) WHERE source = 'proposed'/);
});