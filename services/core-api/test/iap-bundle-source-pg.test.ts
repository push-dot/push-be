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

const buyer = async (t: TestContext, bundleId: string) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return null;
  }
  const userId = crypto.randomUUID();
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'google', $2, 'fixture')", [userId, userId]);
  const receipt = (productId: string, token: string) => ({
    productId, originalTransactionId: token, bundleId, expiresAt: "2026-12-02T09:00:00.000Z", consumable: false,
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
  return { verify, billing };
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
