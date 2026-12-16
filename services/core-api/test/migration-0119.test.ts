import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const migrationPath = resolve(
  import.meta.dirname,
  "../../../db/migrations/0119_evidence_draft_card.sql",
);

const sql = () => readFileSync(migrationPath, "utf8");

test("migration 0119 adds EVIDENCE_DRAFT to the approvals kinds", () => {
  const text = sql();
  assert.match(text, /DROP CONSTRAINT IF EXISTS approvals_kind_chk/);
  for (const kind of [
    "EVIDENCE_USE", "DOCUMENT_FINALIZE", "APPLICATION_SUBMIT", "CLI_EXECUTE", "DOCUMENT_EDIT",
    "TOOL_ACTION", "RESUME_GATE", "EMPLOYER_GATE", "SECURE_INPUT", "LOGIN_METHOD", "SECRET_USE", "EVIDENCE_DRAFT",
  ]) {
    assert.match(text, new RegExp(`'${kind}'`));
  }
});