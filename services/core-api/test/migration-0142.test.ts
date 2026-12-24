import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0142_signup_reviews.sql"), "utf8");

test("migration 0142 creates the signup review queue and its pending index", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS signup_reviews/);
  assert.match(sql, /user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /ip_bucket_hash text NOT NULL/);
  assert.match(sql, /status text NOT NULL DEFAULT 'PENDING' CHECK \(status IN \('PENDING','CLEARED','CONFIRMED'\)\)/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS signup_reviews_pending ON signup_reviews \(created_at\) WHERE status = 'PENDING'/);
  assert.match(sql, /DROP TABLE IF EXISTS signup_reviews/);
});