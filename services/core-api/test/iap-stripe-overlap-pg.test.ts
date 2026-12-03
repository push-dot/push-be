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

type StripeSub = { status: string; cancel_at_period_end?: boolean; cancel_at?: number };

// A user who once paid through Stripe (the customer id stays on the row). `stripe` is what Stripe answers for that customer's
// subscriptions, or "down" for a failing Stripe; tests change it between calls.
const legacyStripeUser = async (t: TestContext, stripe: StripeSub | "down", coreEnv: CoreEnv = env) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return null;
  }
  const userId = crypto.randomUUID();
  const customer = `cus_${userId}`;
  await pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, plan, subscription_status, stripe_customer_id, period_ends_at) VALUES ($1, 'google', $3, 'fixture', 'FREE', 'CANCELED', $2, '2026-10-01T00:00:00Z')",
    [userId, customer, userId]);
  const fixture = { userId, customer, stripe, lookups: [] as Array<string>, verify, state };
  let receipt: Purchase = { productId: "", originalTransactionId: "", expiresAt: "" };
  const deps: Deps = {
    query: authed(userId), now: () => new Date(NOW),
    transaction: (work) => pg!.transaction!(work),
    fetch: (async (input) => {
      fixture.lookups.push(String(input));
      if (fixture.stripe === "down") {return Response.json({ error: { message: "unavailable" } }, { status: 503 });}
      return Response.json({ object: "list", data: [{ id: "sub_1", customer, ...fixture.stripe }] });
    }),
    stores: {
      verifyApple: async () => ({ ...receipt, bundleId: "app.push.bot", consumable: false }),
      verifyGoogle: async () => { throw new Error("google"); },
      googleLinkedToken: async () => undefined,
      decodeAppleNotification: async () => { throw new Error("apple"); },
      decodeGoogleNotification: async () => { throw new Error("google"); },
    },
  };
  async function verify(purchase: Purchase): Promise<{ status: number; code?: string }> {
    resetLimits();
    receipt = purchase;
    const res = await handle(new Request("https://core.example/api/v1/billing/iap/verify", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ platform: "APP_STORE", productId: purchase.productId, signedTransaction: "jws" }),
    }), coreEnv, deps);
    const body: { error?: { code?: string } } = await res.json();
    return { status: res.status, code: body.error?.code };
  }
  async function state() {
    const user = (await pg!.query("SELECT plan, subscription_status, period_ends_at FROM users WHERE id = $1", [userId])).rows[0];
    const subs = (await pg!.query("SELECT original_transaction_id, product_id, status, expires_at FROM iap_subscriptions WHERE user_id = $1", [userId])).rows;
    const grants = Number((await pg!.query("SELECT count(*) AS n FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE'", [userId])).rows[0]?.n);
    return { plan: user.plan, status: user.subscription_status, periodEndsAt: new Date(String(user.period_ends_at)).toISOString(), subs, grants };
  }
  return fixture;
};

const OK = { status: 200, code: undefined };
const pro = (tx: string, expiresAt = "2026-12-02T09:00:00.000Z"): Purchase => ({ productId: "push.bot.pro.monthly", originalTransactionId: tx, expiresAt });
const ultra = (tx: string, expiresAt: string): Purchase => ({ productId: "push.bot.ultra.monthly", originalTransactionId: tx, expiresAt });

test("after Stripe is canceled, an App Store first purchase, its renewal, its upgrade and a replay all apply", async (t) => {
  const user = await legacyStripeUser(t, { status: "canceled" });
  if (!user) {return;}
  const tx = `tx-${user.userId}`;

  assert.deepEqual(await user.verify(pro(tx)), OK);
  const first = await user.state();
  assert.deepEqual([first.plan, first.status, first.periodEndsAt, first.subs.length], ["PRO", "ACTIVE", "2026-12-02T09:00:00.000Z", 1]);
  assert.deepEqual(user.lookups, [`https://api.stripe.com/v1/subscriptions?limit=100&customer=${user.customer}`]);

  // subscription_status is now ACTIVE and stripe_customer_id is still set: the shape that used to answer 409.
  assert.deepEqual(await user.verify(pro(tx, "2027-01-02T09:00:00.000Z")), OK);
  const renewed = await user.state();
  assert.deepEqual([renewed.plan, renewed.periodEndsAt, renewed.subs.length], ["PRO", "2027-01-02T09:00:00.000Z", 1]);

  assert.deepEqual(await user.verify(ultra(tx, "2027-01-02T09:00:00.000Z")), OK);
  const upgraded = await user.state();
  assert.deepEqual([upgraded.plan, upgraded.subs[0]?.product_id, upgraded.subs.length], ["ULTRA", "push.bot.ultra.monthly", 1]);

  assert.deepEqual(await user.verify(ultra(tx, "2027-01-02T09:00:00.000Z")), OK);
  const replayed = await user.state();
  assert.deepEqual([replayed.plan, replayed.periodEndsAt, replayed.subs.length, replayed.grants], ["ULTRA", "2027-01-02T09:00:00.000Z", 1, upgraded.grants]);
  // Only the first purchase asked Stripe.
  assert.equal(user.lookups.length, 1);
});

test("while Stripe still bills, an App Store subscription is refused and nothing is written", async (t) => {
  for (const status of ["active", "trialing", "past_due"]) {
    const user = await legacyStripeUser(t, { status });
    if (!user) {return;}
    assert.deepEqual(await user.verify(pro(`tx-${user.userId}`)), { status: 409, code: "ALREADY_SUBSCRIBED" }, status);
    const after = await user.state();
    assert.deepEqual([after.plan, after.status, after.subs.length, after.grants], ["FREE", "CANCELED", 0, 0], status);
  }
});

test("a Stripe subscription canceled at period end does not block an App Store purchase", async (t) => {
  for (const stripe of [{ status: "active", cancel_at_period_end: true }, { status: "trialing", cancel_at: Math.floor(NOW / 1000) + 86_400 }]) {
    const user = await legacyStripeUser(t, stripe);
    if (!user) {return;}
    assert.deepEqual(await user.verify(pro(`tx-${user.userId}`)), OK, JSON.stringify(stripe));
    const after = await user.state();
    assert.deepEqual([after.plan, after.status, after.subs.length], ["PRO", "ACTIVE", 1], JSON.stringify(stripe));
  }
});

test("a subscription the user already holds renews without Stripe; a new one waits for Stripe", async (t) => {
  const user = await legacyStripeUser(t, { status: "canceled" });
  if (!user) {return;}
  const tx = `tx-${user.userId}`;
  assert.deepEqual(await user.verify(pro(tx)), OK);

  // Stripe failing, or showing an old live subscription next to the store one, does not stop the renewal or the upgrade.
  for (const stripe of ["down", { status: "active" }] as const) {
    user.stripe = stripe;
    user.lookups.length = 0;
    assert.deepEqual(await user.verify(pro(tx, "2027-01-02T09:00:00.000Z")), OK, JSON.stringify(stripe));
    assert.deepEqual(await user.verify(ultra(tx, "2027-01-02T09:00:00.000Z")), OK, JSON.stringify(stripe));
    assert.deepEqual(user.lookups, [], JSON.stringify(stripe));
  }
  const renewed = await user.state();
  assert.deepEqual([renewed.plan, renewed.periodEndsAt, renewed.subs.length], ["ULTRA", "2027-01-02T09:00:00.000Z", 1]);

  // A different subscription is a new one: Stripe is asked, and its failure is a 502 that writes nothing.
  user.stripe = "down";
  const grants = renewed.grants;
  assert.deepEqual(await user.verify(pro(`other-${tx}`)), { status: 502, code: "PROVIDER_ERROR" });
  assert.equal(user.lookups.length, 1);
  const after = await user.state();
  assert.deepEqual([after.plan, after.subs.length, after.grants], ["ULTRA", 1, grants]);
});

test("a first App Store purchase while Stripe fails is a 502 and writes nothing", async (t) => {
  const user = await legacyStripeUser(t, "down");
  if (!user) {return;}
  assert.deepEqual(await user.verify(pro(`tx-${user.userId}`)), { status: 502, code: "PROVIDER_ERROR" });
  const after = await user.state();
  assert.deepEqual([after.plan, after.status, after.subs.length, after.grants], ["FREE", "CANCELED", 0, 0]);
});

test("without Stripe configured, an App Store purchase applies without asking Stripe", async (t) => {
  const { STRIPE_SECRET_KEY: _unset, ...unconfigured } = env;
  const user = await legacyStripeUser(t, { status: "active" }, unconfigured);
  if (!user) {return;}
  assert.deepEqual(await user.verify(pro(`tx-${user.userId}`)), OK);
  assert.deepEqual(user.lookups, []);
  assert.equal((await user.state()).plan, "PRO");
});
