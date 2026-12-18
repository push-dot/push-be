import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0121_notification_pushed_at.sql",
), "utf8");

test("migration 0121 adds a nullable pushed_at to notifications", () => {
  assert.match(sql, /ALTER TABLE notifications ADD COLUMN IF NOT EXISTS pushed_at timestamptz;/);
  assert.doesNotMatch(sql, /pushed_at[^;]*NOT NULL/);
});
