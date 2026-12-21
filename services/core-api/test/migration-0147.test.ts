import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0147_provider_blocks.sql"), "utf8");

test("migration 0147 creates provider_blocks with a checked cause and a revert", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS provider_blocks/);
  assert.match(sql, /provider text PRIMARY KEY/);
  assert.match(sql, /cause text NOT NULL CHECK \(cause IN \('provider_auth', 'provider_credit', 'model_unavailable', 'not_configured'\)\)/);
  assert.match(sql, /opened_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /DROP TABLE IF EXISTS provider_blocks/);
});