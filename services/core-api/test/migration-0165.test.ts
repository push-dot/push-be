import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(
  import.meta.dirname,
  "../../../db/migrations/0165_google_drive.sql",
), "utf8");

test("migration 0165 creates the Google Drive connection and picked files", () => {
  assert.match(sql, /-- Revert:/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS google_drive_connections/);
  assert.match(sql, /user_id uuid PRIMARY KEY REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(sql, /access_ciphertext bytea NOT NULL/);
  assert.match(sql, /access_nonce bytea NOT NULL/);
  assert.match(sql, /refresh_ciphertext bytea/);
  assert.match(sql, /refresh_nonce bytea/);
  assert.match(sql, /token_expires_at timestamptz/);
  assert.match(sql, /needs_reauth boolean NOT NULL DEFAULT false/);
  assert.match(sql, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /updated_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS google_drive_files/);
  assert.match(sql, /file_id text NOT NULL/);
  assert.match(sql, /name text NOT NULL DEFAULT ''/);
  assert.match(sql, /mime_type text NOT NULL DEFAULT ''/);
  assert.match(sql, /status text NOT NULL CHECK \(status IN \('IMPORTING',\s*'READY',\s*'FAILED'\)\)/);
  assert.match(sql, /picked_at timestamptz NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(user_id, file_id\)/);
  assert.match(sql, /DROP TABLE IF EXISTS google_drive_files/);
  assert.match(sql, /DROP TABLE IF EXISTS google_drive_connections/);
});