import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0128_imported_sources_check_feedback.sql",
), "utf8");

test("migration 0128 separates imported RAG sources and adds check feedback", () => {
  assert.match(sql, /origin IN \('UPLOAD', 'AI', 'GOOGLE_DRIVE', 'NOTION'\)/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS sources_external_key/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS check_feedback/);
  assert.match(sql, /action IN \('hide', 'not_useful'\)/);
});