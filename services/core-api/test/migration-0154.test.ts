import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0154_code_plugin_permissions.sql"), "utf8");

test("migration 0154 adds granted permissions, backfills the three plugins, and creates the install event log", () => {
  assert.match(sql, /ALTER TABLE code\.plugin_installs ADD COLUMN IF NOT EXISTS granted_permissions jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
  assert.match(sql, /UPDATE code\.plugin_installs SET granted_permissions = '\["agents","commands","rules"\]'::jsonb WHERE plugin_id = 'pstack'/);
  assert.match(sql, /UPDATE code\.plugin_installs SET granted_permissions = '\["hooks","skills"\]'::jsonb WHERE plugin_id = 'superpowers'/);
  assert.match(sql, /UPDATE code\.plugin_installs SET granted_permissions = '\["tools:push-app"\]'::jsonb WHERE plugin_id = 'push-app'/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS code\.plugin_install_events/);
});