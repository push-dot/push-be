import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NOW = Date.parse("2026-11-02T09:00:00.000Z");

const env: CoreEnv = {
  APP_ENV: "production", PAYMENTS_ENABLED: "1", STRIPE_SECRET_KEY: "sk_test",
  APPLE_BUNDLE_ID: "app.push.mobile", APPLE_BOT_BUNDLE_ID: "app.push.bot",
  IAP_PRODUCT_PRO: "push.pro.monthly", IAP_PRODUCT_ULTRA: "push.ultra.monthly",
  IAP_BOT_PRODUCT_PRO: "push.bot.pro.monthly", IAP_BOT_PRODUCT_ULTRA: "push.bot.ultra.monthly",
};

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const authed = (userId: string): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: "idem" }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.includes("access_tokens")) {
    const user = (await pg!.query("SELECT plan, subscription_status, stripe_customer_id, period_ends_at FROM users WHERE id = $1", [userId])).rows[0];
    return { rows: [{
      id: userId, display_name: "fixture", locale: "ko", plan: user.plan ?? "FREE", subscription_status: user.subscription_status ?? "NONE",
      stripe_customer_id: user.stripe_customer_id, period_ends_at: user.period_ends_at, created_at: new Date(NOW).toISOString(),
      token_expires_at: "2099-01-01T00:00:00Z", is_employer: false, company_id: null, company_role: null,
    }], rowCount: 1 };
  }
  return pg!.query(sql, params);
};

type Purchase = { productId: string; originalTransactionId: string; expiresAt: string };

// A user who once paid through Stripe (the customer id stays on the row) and whose Stripe subscriptions now have `stripeStatus`.
const legacyStripeUser = async (t: TestContext, stripeStatus: string) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return null;
  }
  const userId = crypto.randomUUID();
  const customer = `cus_${userId}`;
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, subscription_status, stripe_customer_id, period_ends_at) VALUES ($1, 'google', $3, 'fixture', 'FREE', 'CANCELED', $2, '2026-10-01T00:00:00Z')",
    [userId, customer, userId]);
  const lookups: Array<string> = [];
  let receipt: Purchase = { productId: "", originalTransactionId: "", expiresAt: "" };
  const deps: Deps = {
    query: authed(userId), now: () => new Date(NOW),
    transaction: (work) => pg!.transaction!(work),
    fetch: (async (input) => {
      lookups.push(String(input));
      return Response.json({ object: "list", data: [{ id: "sub_1", customer, status: stripeStatus }] });
    }),
    stores: {
      verifyApple: async () => ({ ...receipt, bundleId: "app.push.bot", consumable: false }),
      verifyGoogle: async () => { throw new Error("google"); },
      googleLinkedToken: async () => undefined,
      decodeAppleNotification: async () => { throw new Error("apple"); },
      decodeGoogleNotification: async () => { throw new Error("google"); },
    },
  };
  const verify = async (purchase: Purchase): Promise<{ status: number; code?: string }> => {
    resetLimits();
    receipt = purchase;
    const res = await handle(new Request("https://core.example/api/v1/billing/iap/verify", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ platform: "APP_STORE", productId: purchase.productId, signedTransaction: "jws" }),
    }), env, deps);
    const body: { error?: { code?: string } } = await res.json();
    return { status: res.status, code: body.error?.code };
  };
  const state = async () => {
    const user = (await pg!.query("SELECT plan, subscription_status, period_ends_at FROM users WHERE id = $1", [userId])).rows[0];
    const subs = (await pg!.query("SELECT original_transaction_id, product_id, status, expires_at FROM iap_subscriptions WHERE user_id = $1", [userId])).rows;
    const grants = Number((await pg!.query("SELECT count(*) AS n FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE'", [userId])).rows[0]?.n);
    return { plan: user.plan, status: user.subscription_status, periodEndsAt: new Date(String(user.period_ends_at)).toISOString(), subs, grants };
  };
  return { userId, customer, lookups, verify, state };
};

test("after Stripe is canceled, an App Store first purchase, its renewal, its upgrade and a replay all apply", async (t) => {
  const user = await legacyStripeUser(t, "canceled");
  if (!user) {return;}
  const tx = `tx-${user.userId}`;

  assert.deepEqual(await user.verify({ productId: "push.bot.pro.monthly", originalTransactionId: tx, expiresAt: "2026-12-02T09:00:00.000Z" }), { status: 200, code: undefined });
  const first = await user.state();
  assert.deepEqual([first.plan, first.status, first.periodEndsAt, first.subs.length], ["PRO", "ACTIVE", "2026-12-02T09:00:00.000Z", 1]);
  assert.deepEqual(user.lookups, [`https://api.stripe.com/v1/subscriptions?limit=100&customer=${user.customer}`]);

  // subscription_status is now ACTIVE and stripe_customer_id is still set: the shape that used to answer 409.
  assert.deepEqual(await user.verify({ productId: "push.bot.pro.monthly", originalTransactionId: tx, expiresAt: "2027-01-02T09:00:00.000Z" }), { status: 200, code: undefined });
  const renewed = await user.state();
  assert.deepEqual([renewed.plan, renewed.periodEndsAt, renewed.subs.length], ["PRO", "2027-01-02T09:00:00.000Z", 1]);

  assert.deepEqual(await user.verify({ productId: "push.bot.ultra.monthly", originalTransactionId: tx, expiresAt: "2027-01-02T09:00:00.000Z" }), { status: 200, code: undefined });
  const upgraded = await user.state();
  assert.deepEqual([upgraded.plan, upgraded.subs[0]?.product_id, upgraded.subs.length], ["ULTRA", "push.bot.ultra.monthly", 1]);

  assert.deepEqual(await user.verify({ productId: "push.bot.ultra.monthly", originalTransactionId: tx, expiresAt: "2027-01-02T09:00:00.000Z" }), { status: 200, code: undefined });
  const replayed = await user.state();
  assert.deepEqual([replayed.plan, replayed.periodEndsAt, replayed.subs.length, replayed.grants], ["ULTRA", "2027-01-02T09:00:00.000Z", 1, upgraded.grants]);
});

test("while Stripe still bills, an App Store subscription is refused and nothing is written", async (t) => {
  for (const stripeStatus of ["active", "trialing", "past_due"]) {
    const user = await legacyStripeUser(t, stripeStatus);
    if (!user) {return;}
    assert.deepEqual(await user.verify({ productId: "push.bot.pro.monthly", originalTransactionId: `tx-${user.userId}`, expiresAt: "2026-12-02T09:00:00.000Z" }),
      { status: 409, code: "ALREADY_SUBSCRIBED" }, stripeStatus);
    const after = await user.state();
    assert.deepEqual([after.plan, after.status, after.subs.length, after.grants], ["FREE", "CANCELED", 0, 0], stripeStatus);
  }
});
