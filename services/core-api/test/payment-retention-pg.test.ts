// D6 on a migrated Postgres (BILLING_PG_URL): deleting the owner keeps the
// payment rows without the person, and the 5-year sweep deletes only those.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sweepPaymentRecords } from "../src/billing/payment-retention.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: LivePg | undefined;
before(async () => { if (URL_) {db = await livePg(URL_, 5);} });
after(async () => { await db?.close(); });

const seedUserRow = async (): Promise<{ user: string; row: string }> => {
  const user = crypto.randomUUID();
  const row = crypto.randomUUID();
  await db!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'retention')",
    [user]);
  await db!.query(
    "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES ($1::uuid, $2::uuid, 'APP_STORE', $3, 'pro', 'ACTIVE')",
    [row, user, crypto.randomUUID()]);
  return { user, row };
};

const seedCompanyOrder = async (): Promise<{ company: string; order: string }> => {
  const company = crypto.randomUUID();
  const order = crypto.randomUUID();
  await db!.query("INSERT INTO companies (id, name) VALUES ($1::uuid, 'retention')", [company]);
  await db!.query(
    "INSERT INTO toss_orders (order_id, company_id, kind, amount, status) VALUES ($1::uuid, $2::uuid, 'PLAN', 1000, 'DONE')",
    [order, company]);
  return { company, order };
};

test("a deleted user's IAP row stays without the user and is swept after 5 years", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const old = await seedUserRow();
  const young = await seedUserRow();
  t.after(async () => {
    await db!.query("DELETE FROM iap_subscriptions WHERE id = ANY($1::uuid[])", [[old.row, young.row]]);
  });
  await db.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [[old.user, young.user]]);

  const kept = await db.query(
    "SELECT id, user_id, detached_at FROM iap_subscriptions WHERE id = ANY($1::uuid[])",
    [[old.row, young.row]]);
  assert.equal(kept.rows.length, 2);
  for (const row of kept.rows) {
    assert.equal(row.user_id, null);
    assert.ok(row.detached_at !== null);
  }

  await db.query("UPDATE iap_subscriptions SET detached_at = now() - interval '6 years' WHERE id = $1::uuid", [old.row]);
  await db.query("UPDATE iap_subscriptions SET detached_at = now() - interval '4 years' WHERE id = $1::uuid", [young.row]);
  await sweepPaymentRecords(db.query);

  const left = await db.query("SELECT id FROM iap_subscriptions WHERE id = ANY($1::uuid[])", [[old.row, young.row]]);
  assert.deepEqual(left.rows.map((row) => String(row.id)), [young.row]);
});

test("a deleted company's toss order stays without the company and is swept after 5 years", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const old = await seedCompanyOrder();
  const young = await seedCompanyOrder();
  t.after(async () => {
    await db!.query("DELETE FROM toss_orders WHERE order_id = ANY($1::uuid[])", [[old.order, young.order]]);
  });
  await db.query("DELETE FROM companies WHERE id = ANY($1::uuid[])", [[old.company, young.company]]);

  const kept = await db.query(
    "SELECT order_id, company_id, detached_at FROM toss_orders WHERE order_id = ANY($1::uuid[])",
    [[old.order, young.order]]);
  assert.equal(kept.rows.length, 2);
  for (const row of kept.rows) {
    assert.equal(row.company_id, null);
    assert.ok(row.detached_at !== null);
  }

  await db.query("UPDATE toss_orders SET detached_at = now() - interval '6 years' WHERE order_id = $1::uuid", [old.order]);
  await db.query("UPDATE toss_orders SET detached_at = now() - interval '4 years' WHERE order_id = $1::uuid", [young.order]);
  await sweepPaymentRecords(db.query);

  const left = await db.query("SELECT order_id FROM toss_orders WHERE order_id = ANY($1::uuid[])", [[old.order, young.order]]);
  assert.deepEqual(left.rows.map((row) => String(row.order_id)), [young.order]);
});

test("only a ledger line without a person and without a company is swept, after 5 years", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user } = await seedUserRow();
  const { company } = await seedCompanyOrder();
  const line = async (who: string | null, firm: string | null, years: number): Promise<string> => {
    const id = crypto.randomUUID();
    await db!.query(
      "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'PURCHASE', 1, 1, now() - make_interval(years => $4))",
      [id, who, firm, years]);
    return id;
  };
  const gone = await line(null, null, 6);
  const kept = [await line(null, null, 4), await line(user, null, 6), await line(null, company, 6)];
  await sweepPaymentRecords(db.query);
  const left = await db.query("SELECT id FROM billing_ledger WHERE id = ANY($1::uuid[])", [[gone, ...kept]]);
  assert.deepEqual(new Set(left.rows.map((row) => String(row.id))), new Set(kept));
});
