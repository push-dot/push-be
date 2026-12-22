import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0164_google_calendar_name.sql",
), "utf8");

test("migration 0164 keeps the calendar name on the connection row", () => {
  assert.match(sql, /-- Revert:/);
  assert.match(sql, /ALTER TABLE google_integrations\s+ADD COLUMN IF NOT EXISTS calendar_name text;/);
});
