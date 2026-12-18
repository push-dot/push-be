import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0138_bot_routines_event_triggers.sql",
), "utf8");

test("migration 0138 registers routines, wakeups and every F-10 event target", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bot_routines/);
  assert.match(sql, /interval_minutes IN \(240, 720, 1440\)/);
  assert.match(sql, /UNIQUE \(routine_id, slot_key\)/);
  assert.match(sql, /UNIQUE \(bot_id, service, event_key\)/);
  assert.match(sql, /service IN \('INTERNAL', 'GMAIL', 'GOOGLE_CALENDAR', 'GOOGLE_DRIVE', 'EMAIL'\)/);
  assert.match(sql, /UNIQUE \(user_id, item_key\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS bot_check_usage/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS ops_alerts/);
  assert.match(sql, /'CHECK_OFFER'/);
});
