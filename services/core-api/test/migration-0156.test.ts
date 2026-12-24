import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0156_admin_access_log.sql"), "utf8");

test("migration 0156 creates the operator admin access log kept for two years", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS admin_access_log \(/);
  assert.match(sql, /id bigserial PRIMARY KEY/);
  assert.match(sql, /operator text NOT NULL/);
  assert.match(sql, /method text NOT NULL/);
  assert.match(sql, /path text NOT NULL/);
  assert.match(sql, /status int NOT NULL/);
  assert.match(sql, /detail jsonb/);
  assert.match(sql, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS admin_access_log_created_at_idx\s+ON admin_access_log \(created_at\)/);
  assert.match(sql, /2 years/);
  assert.match(sql, /TG_OP = 'DELETE' AND OLD\.created_at < now\(\) - interval '1 year'/);
  assert.match(sql, /-- Revert:/);
});
