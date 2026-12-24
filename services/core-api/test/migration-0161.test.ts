import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0161_marketing_consent_events.sql",
), "utf8");

test("migration 0161 records every marketing choice with its source", () => {
  assert.match(sql, /Revert: DROP TABLE marketing_consent_events;/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS marketing_consent_events/);
  assert.match(sql, /id uuid PRIMARY KEY/);
  assert.match(sql, /user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /marketing boolean NOT NULL/);
  assert.match(sql, /source text NOT NULL CHECK \(source IN \('consents', 'terms'\)\)/);
  assert.match(sql, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS marketing_consent_events_user_idx\s+ON marketing_consent_events \(user_id, created_at DESC\)/);
});