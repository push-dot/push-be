import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

test("migration 0158 takes a chat stream slot under the scope lock in one call", () => {
  const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0158_concurrency_slot_acquire.sql"), "utf8");
  assert.match(sql, /CREATE OR REPLACE FUNCTION concurrency_slot_acquire\(p_scope text, p_holder text, p_cap int, p_ttl_ms int\)/);
  assert.match(sql, /LANGUAGE plpgsql VOLATILE/);
  assert.match(sql, /PERFORM pg_advisory_xact_lock\(hashtext\(p_scope\)\);\s+DELETE FROM concurrency_slots WHERE scope = p_scope AND expires_at <= now\(\);/);
  assert.match(sql, /RETURN FOUND;/);
});
