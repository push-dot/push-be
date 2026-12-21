import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0145_loop_guard_card.sql"), "utf8");

test("migration 0145 adds LOOP_GUARD to the approvals kinds", () => {
  const added = sql.match(/ALTER TABLE approvals ADD CONSTRAINT approvals_kind_chk CHECK \(kind IN \(([\s\S]*?)\);/);
  assert.ok(added, "the migration re-adds approvals_kind_chk");
  for (const kind of [
    "EVIDENCE_USE",
    "DOCUMENT_FINALIZE",
    "APPLICATION_SUBMIT",
    "CLI_EXECUTE",
    "DOCUMENT_EDIT",
    "TOOL_ACTION",
    "RESUME_GATE",
    "EMPLOYER_GATE",
    "SECURE_INPUT",
    "LOGIN_METHOD",
    "SECRET_USE",
    "EVIDENCE_DRAFT",
    "CHECK_OFFER",
    "LOOP_GUARD",
  ]) {
    assert.match(added[1], new RegExp(`'${kind}'`), kind);
  }
});