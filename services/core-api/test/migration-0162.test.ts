import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0162_connection_revocations.sql",
), "utf8");

test("migration 0162 queues revoked tokens and prepares notion refresh state", () => {
  assert.match(sql, /-- Revert:/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS oauth_revocations/);
  assert.match(sql, /id uuid PRIMARY KEY/);
  assert.match(sql, /user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /provider text NOT NULL CHECK \(provider IN \('google', 'notion'\)\)/);
  assert.match(sql, /token_ciphertext bytea NOT NULL/);
  assert.match(sql, /token_nonce bytea NOT NULL/);
  assert.match(sql, /attempts int NOT NULL DEFAULT 0/);
  assert.match(sql, /next_attempt_at timestamptz NOT NULL/);
  assert.match(sql, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_oauth_revocations_next_attempt\s+ON oauth_revocations \(next_attempt_at\)/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS needs_reauth boolean NOT NULL DEFAULT false/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS refresh_ciphertext bytea/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS refresh_nonce bytea/);
});
