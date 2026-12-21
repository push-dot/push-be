import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(
  resolve(import.meta.dirname, "../../../db/migrations/0153_inbound_email_sender_verified.sql"),
  "utf8",
);

test("migration 0153 adds sender_verified boolean NOT NULL DEFAULT false", () => {
  assert.match(sql, /ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS sender_verified boolean NOT NULL DEFAULT false/);
});