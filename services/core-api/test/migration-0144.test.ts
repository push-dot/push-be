import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0144_refresh_token_revoked_reason.sql"), "utf8");

test("migration 0144 adds a nullable revoked_reason to refresh_tokens", () => {
  assert.match(sql, /ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked_reason text/);
  assert.doesNotMatch(sql, /revoked_reason text NOT NULL/);
});