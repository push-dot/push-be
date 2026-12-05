import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  APP_ENV: "production", PAYMENTS_ENABLED: "1",
  APPLE_BUNDLE_ID: "app.push.mobile", GOOGLE_PLAY_PACKAGE: "app.push.mobile", APPLE_BOT_BUNDLE_ID: "app.push.bot",
  IAP_PRODUCT_PRO: "push.pro.monthly", IAP_PRODUCT_ULTRA: "push.ultra.monthly",
  IAP_BOT_PRODUCT_PRO: "push.bot.pro.monthly", IAP_BOT_PRODUCT_ULTRA: "push.bot.ultra.monthly",
};

type Billing = { data: { plan: string; source: string | null; sourceBundleId: string | null } };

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

const buyer = async (t: TestContext, bundleOf: string | undefined | ((productId: string) => string), expiries: Record<string, string> = {}) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return null;
  }
  const userId = crypto.randomUUID();
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'google', $2, 'fixture')", [userId, userId]);
  const receipt = (productId: string, token: string) => ({
    productId, originalTransactionId: token, bundleId: typeof bundleOf === "function" ? bundleOf(productId) : bundleOf, expiresAt: expiries[productId] ?? "2026-12-02T09:00:00.000Z", consumable: false,
  });
  const deps: Deps = {
    query: authed(userId), now: () => new Date(NOW),
    transaction: (work) => pg!.transaction!(work),
    stores: {
      verifyApple: async (signed) => receipt(signed.split(":")[0] ?? "", signed),
      verifyGoogle: async (token, productId) => receipt(productId, token),
      googleLinkedToken: async () => undefined,
      decodeAppleNotification: async () => { throw new Error("apple"); },
      decodeGoogleNotification: async () => { throw new Error("google"); },
    },
  };
  const verify = async (platform: "APP_STORE" | "GOOGLE_PLAY", productId: string): Promise<number> => {
    resetLimits();
    const token = `${productId}:${userId}`;
    const res = await handle(new Request("https://core.example/api/v1/billing/iap/verify", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(platform === "APP_STORE" ? { platform, productId, signedTransaction: token } : { platform, productId, purchaseToken: token }),
    }), env, deps);
    return res.status;
  };
  const billing = async (): Promise<Billing["data"]> => {
    resetLimits();
    const res = await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer t" } }), env, deps);
    assert.equal(res.status, 200);
    const body: Billing = await res.json();
    return body.data;
  };
  return { userId, verify, billing };
};

test("GET billing names the app a store subscription was bought in", async (t) => {
  const bot = await buyer(t, "app.push.bot");
  if (!bot) {return;}
  const none = await bot.billing();
  assert.deepEqual([none.plan, none.source, none.sourceBundleId], ["FREE", null, null]);
  assert.equal(await bot.verify("APP_STORE", "push.bot.ultra.monthly"), 200);
  const fromBot = await bot.billing();
  assert.deepEqual([fromBot.plan, fromBot.source, fromBot.sourceBundleId], ["ULTRA", "APP_STORE", "app.push.bot"]);

  const ios = await buyer(t, "app.push.mobile");
  assert.equal(await ios!.verify("APP_STORE", "push.pro.monthly"), 200);
  const fromIos = await ios!.billing();
  assert.deepEqual([fromIos.plan, fromIos.source, fromIos.sourceBundleId], ["PRO", "APP_STORE", "app.push.mobile"]);

  const play = await buyer(t, "app.push.mobile");
  assert.equal(await play!.verify("GOOGLE_PLAY", "push.ultra.monthly"), 200);
  const fromPlay = await play!.billing();
  assert.deepEqual([fromPlay.plan, fromPlay.source, fromPlay.sourceBundleId], ["ULTRA", "GOOGLE_PLAY", "app.push.mobile"]);
});

test("a receipt for one app's product from the other app's bundle is refused", async (t) => {
  const crossed = await buyer(t, "app.push.bot");
  if (!crossed) {return;}
  assert.equal(await crossed.verify("APP_STORE", "push.pro.monthly"), 400);
  assert.equal((await crossed.billing()).sourceBundleId, null);
  const back = await buyer(t, "app.push.mobile");
  assert.equal(await back!.verify("APP_STORE", "push.bot.pro.monthly"), 400);
});

const appOfProduct = (productId: string) => productId.startsWith("push.bot.") ? "app.push.bot" : "app.push.mobile";

test("with a subscription in each app, GET billing names the app of the store subscription that drives the plan", async (t) => {
  const expiries = { "push.pro.monthly": "2026-12-20T09:00:00.000Z", "push.bot.ultra.monthly": "2026-12-10T09:00:00.000Z" };
  for (const order of [["push.pro.monthly", "push.bot.ultra.monthly"], ["push.bot.ultra.monthly", "push.pro.monthly"]]) {
    const both = await buyer(t, appOfProduct, expiries);
    if (!both) {return;}
    for (const productId of order) {assert.equal(await both.verify("APP_STORE", productId), 200, productId);}
    const read = await both.billing();
    assert.deepEqual([read.source, read.sourceBundleId], ["APP_STORE", "app.push.mobile"], order.join(" then "));
  }
});

test("a Google Play receipt never maps a push-bot product, also without a bundle", async (t) => {
  for (const bundleId of ["app.push.mobile", undefined]) {
    const play = await buyer(t, bundleId);
    if (!play) {return;}
    assert.equal(await play.verify("GOOGLE_PLAY", "push.bot.pro.monthly"), 400, String(bundleId));
    assert.equal(await play.verify("GOOGLE_PLAY", "push.pro.monthly"), 200, String(bundleId));
  }
});

test("migration 0090 labels an earlier purchase as the Push app's", async (t) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return;
  }
  const userId = crypto.randomUUID();
  const token = `legacy-${userId}`;
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'google', $2, 'fixture')", [userId, userId]);
  await pg.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES ($1, $2, 'APP_STORE', $3, 'push.pro.monthly', 'ACTIVE')", [crypto.randomUUID(), userId, token]);
  await pg.query(readFileSync(resolve(import.meta.dirname, "../../../db/migrations/0090_iap_subscription_bundle.sql"), "utf8"));
  assert.equal((await pg.query("SELECT bundle_id FROM iap_subscriptions WHERE original_transaction_id = $1", [token])).rows[0]?.bundle_id, "app.push.mobile");
});
