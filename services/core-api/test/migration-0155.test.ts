import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

const sql = readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0155_payment_records_kept.sql"), "utf8");

test("migration 0155 keeps payment rows without their owner and stamps when they were detached", () => {
  assert.match(sql, /ALTER TABLE iap_subscriptions ALTER COLUMN user_id DROP NOT NULL/);
  assert.match(sql, /ALTER TABLE iap_subscriptions DROP CONSTRAINT IF EXISTS iap_subscriptions_user_id_fkey/);
  assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES users\(id\) ON DELETE SET NULL/);
  assert.match(sql, /ALTER TABLE toss_orders ALTER COLUMN company_id DROP NOT NULL/);
  assert.match(sql, /ALTER TABLE toss_orders DROP CONSTRAINT IF EXISTS toss_orders_company_id_fkey/);
  assert.match(sql, /FOREIGN KEY \(company_id\) REFERENCES companies\(id\) ON DELETE SET NULL/);
  assert.match(sql, /ALTER TABLE iap_subscriptions ADD COLUMN IF NOT EXISTS detached_at timestamptz/);
  assert.match(sql, /ALTER TABLE toss_orders ADD COLUMN IF NOT EXISTS detached_at timestamptz/);
  assert.match(sql, /CREATE OR REPLACE FUNCTION payment_record_detached\(\) RETURNS trigger/);
  assert.match(sql, /OLD\.user_id IS NOT NULL AND NEW\.user_id IS NULL THEN\s+NEW\.detached_at = now\(\)/);
  assert.match(sql, /OLD\.company_id IS NOT NULL AND NEW\.company_id IS NULL THEN\s+NEW\.detached_at = now\(\)/);
  assert.match(sql, /DROP TRIGGER IF EXISTS iap_subscriptions_payment_detached ON iap_subscriptions/);
  assert.match(sql, /BEFORE UPDATE ON iap_subscriptions/);
  assert.match(sql, /DROP TRIGGER IF EXISTS toss_orders_payment_detached ON toss_orders/);
  assert.match(sql, /BEFORE UPDATE ON toss_orders/);
  assert.match(sql, /-- Revert:/);
  assert.doesNotMatch(sql, /ALTER TABLE billing_ledger/);
});