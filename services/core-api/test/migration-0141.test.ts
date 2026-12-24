import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0141_document_share_expiry.sql"), "utf8");

test("migration 0141 expires document shares 30 days after creation", () => {
  assert.match(sql, /ALTER TABLE document_shares ADD COLUMN IF NOT EXISTS expires_at timestamptz/);
  assert.match(sql, /UPDATE document_shares SET expires_at = created_at \+ interval '30 days' WHERE expires_at IS NULL/);
  assert.match(sql, /ALTER TABLE document_shares ALTER COLUMN expires_at SET NOT NULL/);
  assert.match(sql, /ALTER TABLE document_shares DROP COLUMN expires_at/);
});