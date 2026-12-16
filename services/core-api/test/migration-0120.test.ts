import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0120_posting_copies.sql",
), "utf8");

test("migration 0120 links a posting copy to its base and one posting or job", () => {
  assert.match(sql, /ADD COLUMN IF NOT EXISTS base_document_id uuid REFERENCES documents\(id\) ON DELETE SET NULL/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS posting_id uuid REFERENCES job_postings\(id\) ON DELETE SET NULL/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS job_id uuid REFERENCES jobs\(id\) ON DELETE SET NULL/);
  assert.match(sql, /CHECK \(base_document_id IS NULL OR num_nonnulls\(posting_id, job_id\) = 1\)/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS documents_posting_copy ON documents \(base_document_id, COALESCE\(posting_id, job_id\)\) WHERE base_document_id IS NOT NULL AND status <> 'ARCHIVED'/);
});
