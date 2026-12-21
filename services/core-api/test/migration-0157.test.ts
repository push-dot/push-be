import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

test("migration 0157 lets account deletion null the audit user columns and nothing else", () => {
  const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0157_audit_events_detach_user.sql"), "utf8");
  assert.match(sql, /CREATE OR REPLACE FUNCTION bot_audit_events_append_only\(\)/);
  assert.match(sql, /to_jsonb\(NEW\) - 'actor_user_id' - 'act_as_user_id'\) = \(to_jsonb\(OLD\) - 'actor_user_id' - 'act_as_user_id'\)/);
  assert.match(sql, /RAISE EXCEPTION 'bot_audit_events is append-only'/);
});
