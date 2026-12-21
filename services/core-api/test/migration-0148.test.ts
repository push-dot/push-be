import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0148_concurrency_slots.sql"), "utf8");

test("migration 0148 creates expiring per-user concurrency slots", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS concurrency_slots/);
  assert.match(sql, /scope text NOT NULL/);
  assert.match(sql, /holder text NOT NULL/);
  assert.match(sql, /expires_at timestamptz NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(scope, holder\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS concurrency_slots_expiry ON concurrency_slots \(expires_at\)/);
  assert.match(sql, /DROP TABLE IF EXISTS concurrency_slots/);
});