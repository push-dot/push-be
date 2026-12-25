import assert from "node:assert/strict";
import { test } from "node:test";

import { topupsLeft } from "../src/billing/credits.ts";
import type { QueryResult } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "87654321-4321-4876-8321-876543218765";
const PRODUCT = "push.bot.credits.topup";
const BOUGHT = new Date("2026-10-21T00:00:00.000Z");

interface Ledger { userId: string; type: string; amount: number; balanceAfter: number; reference: string; createdAt: string; seq: number }
interface Sub { userId: string; productId: string; status: string }
interface World { ledger: Array<Ledger>; subs: Map<string, Sub>; settled: number; query: Deps["query"] }
interface Status { data: { balanceMicroCredits: number; topupMicroCredits: number; plan: string } }
interface Failure { error: { code: string; details: { field?: string } | null } }

const empty: QueryResult = { rows: [], rowCount: 0 };
const rows = (list: QueryResult["rows"]): QueryResult => ({ rows: list, rowCount: list.length });

const env: CoreEnv = {
  APP_ENV: "production", PAYMENTS_ENABLED: "1",
  APPLE_BUNDLE_ID: "app.push.mobile", IAP_PRODUCT_TOPUP: "push.credits.topup", IAP_PRODUCT_PRO: "ios.pro",
  APPLE_BOT_BUNDLE_ID: "app.push.bot", IAP_BOT_PRODUCT_TOPUP: PRODUCT,
};

const lastBalance = (ledger: Array<Ledger>, userId: string): number => ledger.filter((row) => row.userId === userId).at(-1)?.balanceAfter ?? 0;

const closedOf = (ledger: Array<Ledger>, row: Ledger): boolean =>
  ledger.some((other) => other.userId === row.userId && other.type === "REFUND" && other.reference === row.reference);

const topupRows = (world: World, userId: string, productId: unknown): Array<Ledger> => world.ledger.filter((row) =>
  row.userId === userId && row.type === "PURCHASE" && world.subs.get(row.reference)?.userId === userId && world.subs.get(row.reference)?.productId === productId);

const tokenRow = { id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "ACTIVE", stripe_customer_id: null,
  period_ends_at: null, created_at: BOUGHT.toISOString(), token_expires_at: "2099-01-01T00:00:00Z", is_employer: false, company_id: null, company_role: null };

const insertLedger = (world: World, params: Array<unknown>): QueryResult => {
  const [, userId, amount, reference, createdAt, type] = params.map(String);
  if (world.ledger.some((row) => row.userId === userId && row.type === type && row.reference === reference)) {return empty;}
  world.ledger.push({ userId, type, amount: Number(amount), balanceAfter: lastBalance(world.ledger, userId) + Number(amount), reference, createdAt, seq: world.ledger.length + 1 });
  return rows([{ id: "l" }]);
};

const claim = (world: World, params: Array<unknown>): QueryResult => {
  const [, userId, , token, productId, , status] = params.map(String);
  const held = world.subs.get(token);
  if (held && held.userId !== userId) {return empty;}
  world.subs.set(token, { userId, productId, status: held?.status ?? status });
  return rows([{ user_id: userId, status: held?.status ?? status }]);
};

const ledgerQuery = (world: World, sql: string, params: Array<unknown>): QueryResult | null => {
  if (sql.startsWith("INSERT INTO billing_ledger")) {return insertLedger(world, params);}
  if (sql.includes("AS closed FROM billing_ledger l JOIN iap_subscriptions")) {
    return rows([...topupRows(world, String(params[0]), params[1])].reverse().map((row) => ({
      reference_id: row.reference, amount_micro_credits: row.amount, closed: closedOf(world.ledger, row) })));
  }
  if (sql.startsWith("SELECT balance_after FROM billing_ledger")) {return rows([{ balance_after: lastBalance(world.ledger, String(params[0])) }]);}
  if (sql.includes("AS settled FROM ai_usage")) {return rows([{ settled: world.settled }]);}
  if (sql.includes("AS reserved")) {return rows([{ reserved: 0 }]);}
  // The month's plan grant is already there.
  if (sql.startsWith("SELECT 1 FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE' AND reference_id = $2")) {return rows([{ one: 1 }]);}
  return null;
};

const storeQuery = (world: World, sql: string, params: Array<unknown>): QueryResult => {
  if (sql.startsWith("INSERT INTO iap_subscriptions")) {return claim(world, params);}
  if (sql.startsWith("SELECT user_id FROM iap_subscriptions")) {
    const sub = world.subs.get(String(params[0]));
    return sub ? rows([{ user_id: sub.userId }]) : empty;
  }
  if (sql.startsWith("SELECT 1 FROM iap_subscriptions")) {return world.subs.has(String(params[0])) ? rows([{ one: 1 }]) : empty;}
  if (sql.startsWith("SELECT status = 'REPLACED' AS replaced")) {
    const sub = world.subs.get(String(params[0]));
    return sub ? rows([{ replaced: false, user_id: sub.userId, topup: sub.status === "CONSUMED" || sub.status === "REFUNDED", product_id: sub.productId }]) : empty;
  }
  if (sql.startsWith("UPDATE iap_subscriptions SET status = CASE")) {
    const sub = world.subs.get(String(params[0]));
    if (sub) {sub.status = "REFUNDED";}
    return empty;
  }
  if (sql.includes("FOR NO KEY UPDATE")) {return rows([{ id: String(params[0]) }]);}
  return empty;
};

const worldOf = (): World => {
  const world: World = { ledger: [], subs: new Map(), settled: 0, query: async () => empty };
  world.query = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("access_tokens")) {return rows([tokenRow]);}
    if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? rows([{ id: "idem" }]) : empty;}
    return ledgerQuery(world, sql, params) ?? storeQuery(world, sql, params);
  };
  // The plan's monthly credits, granted before the top-up.
  insertLedger(world, ["g", USER, 27_000_000, "monthly:2026-10", "2026-10-01T00:00:00.000Z", "PURCHASE"]);
  return world;
};

const storesOf = (productId: string, bundleId: string, notice = "REFUND"): NonNullable<Deps["stores"]> => ({
  verifyApple: async () => ({ productId, originalTransactionId: "tx-top-1", bundleId, expiresAt: null, consumable: true }),
  googleLinkedToken: async () => undefined,
  verifyGoogle: async () => { throw new Error("google"); },
  decodeAppleNotification: async () => ({ notificationType: notice, originalTransactionId: "tx-top-1", productId, bundleId, expiresAt: null }),
  decodeGoogleNotification: async () => { throw new Error("google"); },
});

let key = 0;
const verify = (world: World, at: Date, productId = PRODUCT, bundleId = "app.push.bot"): Promise<Response> => {
  key += 1;
  const request = new Request("https://core.example/api/v1/billing/iap/verify", {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": `55555555-5555-4555-8555-${String(key).padStart(12, "0")}` },
    body: JSON.stringify({ platform: "APP_STORE", productId, signedTransaction: "jws" }),
  });
  return handle(request, env, { query: world.query, now: () => at, stores: storesOf(productId, bundleId) });
};

const status = async (world: World, at: Date): Promise<Status["data"]> => {
  const res = await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer t" } }), env, { query: world.query, now: () => at });
  assert.equal(res.status, 200);
  const body: Status = await res.json();
  return body.data;
};

const refund = (world: World, at: Date): Promise<Response> => handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: "signed" }),
  env, { query: world.query, now: () => at, stores: storesOf(PRODUCT, "app.push.bot") });

const rowsOf = (world: World, type: string): Array<Ledger> => world.ledger.filter((row) => row.type === type);
const hoursAfter = (at: Date, hours: number): Date => new Date(at.getTime() + hours * 3_600_000);

test("a verified bot top-up grants 9,000,000 micro-credits once per transaction", async () => {
  resetLimits();
  const world = worldOf();
  const first = await verify(world, BOUGHT);
  assert.equal(first.status, 200);
  const replay = await verify(world, BOUGHT);
  assert.equal(replay.status, 200);
  const grants = rowsOf(world, "PURCHASE").filter((row) => row.reference === "tx-top-1");
  assert.deepEqual(grants.map((row) => row.amount), [9_000_000]);
  assert.equal(world.subs.get("tx-top-1")?.status, "CONSUMED");
  const data = await status(world, BOUGHT);
  assert.equal(data.balanceMicroCredits, 36_000_000);
  assert.equal(data.topupMicroCredits, 9_000_000);
});

test("a top-up transaction verified from another account grants nothing", async () => {
  resetLimits();
  const world = worldOf();
  world.subs.set("tx-top-1", { userId: OTHER, productId: PRODUCT, status: "CONSUMED" });
  const res = await verify(world, BOUGHT);
  assert.equal(res.status, 409);
  assert.equal(world.ledger.length, 1);
});

test("a wrong product id is refused and grants nothing", async () => {
  resetLimits();
  const world = worldOf();
  const unknown = await verify(world, BOUGHT, "push.bot.credits.other");
  assert.equal(unknown.status, 400);
  const body: Failure = await unknown.json();
  assert.equal(body.error.details?.field, "productId");
  // The bot product bought in the Push app is not that app's product.
  const otherApp = await verify(world, BOUGHT, PRODUCT, "app.push.mobile");
  assert.equal(otherApp.status, 400);
  assert.equal(world.ledger.length, 1);
});

test("plan credits are spent before top-up credits", async () => {
  resetLimits();
  const world = worldOf();
  await verify(world, BOUGHT);
  world.settled = 20_000_000;
  assert.equal((await status(world, BOUGHT)).topupMicroCredits, 9_000_000);
  world.settled = 30_000_000;
  const data = await status(world, BOUGHT);
  assert.equal(data.balanceMicroCredits, 6_000_000);
  assert.equal(data.topupMicroCredits, 6_000_000);
  world.settled = 36_000_000;
  const spent = await status(world, BOUGHT);
  assert.equal(spent.topupMicroCredits, 0);
});

const open = (reference: string) => ({ reference, amount: 9_000_000n, closed: false });

test("older top-ups are spent before newer ones and the plan credits before both", () => {
  const left = topupsLeft([open("new"), open("old"), { ...open("refunded"), closed: true }], 12_000_000n);
  assert.deepEqual(left.map((item) => [item.reference, item.left]), [["new", 9_000_000n], ["old", 3_000_000n], ["refunded", 0n]]);
  assert.deepEqual(topupsLeft([open("a")], -5n).map((item) => item.left), [0n]);
});

test("an App Store refund takes back the unspent part of that top-up only", async () => {
  resetLimits();
  const world = worldOf();
  await verify(world, BOUGHT);
  world.settled = 25_000_000;
  assert.equal((await refund(world, hoursAfter(BOUGHT, 2))).status, 200);
  assert.equal((await refund(world, hoursAfter(BOUGHT, 3))).status, 200);
  assert.deepEqual(rowsOf(world, "REFUND").map((row) => row.amount), [-9_000_000]);
  assert.equal(world.subs.get("tx-top-1")?.status, "REFUNDED");
  const data = await status(world, hoursAfter(BOUGHT, 3));
  assert.equal(data.balanceMicroCredits, 2_000_000);
  assert.equal(data.topupMicroCredits, 0);
  // A refunded top-up no longer counts toward the balance it shows.
  world.settled = 0;
  assert.equal((await status(world, hoursAfter(BOUGHT, 3))).topupMicroCredits, 0);
});

test("a refund after the plan credits are gone takes back only what is left", async () => {
  resetLimits();
  const world = worldOf();
  await verify(world, BOUGHT);
  world.settled = 32_000_000;
  await refund(world, hoursAfter(BOUGHT, 2));
  assert.deepEqual(rowsOf(world, "REFUND").map((row) => row.amount), [-4_000_000]);
});

// The Push app's credit pack: any top-up that is not the Bot's.
const PUSH_PACK = "push.credits.topup";
const balance = async (world: World, at: Date): Promise<number> => (await status(world, at)).balanceMicroCredits;
const notice = (world: World, type: string, productId: string, bundleId: string): Promise<Response> =>
  handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: "signed" }),
    env, { query: world.query, now: () => BOUGHT, stores: storesOf(productId, bundleId, type) });

for (const [name, settled, taken, left] of [
  ["partly spent", 30_000_000, -6_000_000, 0],
  ["covered by the balance", 20_000_000, -9_000_000, 7_000_000],
] as const) {
  test(`a refunded Push pack that is ${name} takes back only unspent credits, once`, async () => {
    resetLimits();
    const world = worldOf();
    await verify(world, BOUGHT, PUSH_PACK, "app.push.mobile");
    world.settled = settled;
    for (let i = 0; i < 2; i++) {
      assert.equal((await notice(world, "REFUND", PUSH_PACK, "app.push.mobile")).status, 200);
      assert.deepEqual(rowsOf(world, "REFUND").map((row) => row.amount), [taken]);
      assert.equal(await balance(world, BOUGHT), left);
    }
  });
}

test("a store purchase notice for a top-up adds its credits once", async () => {
  resetLimits();
  const world = worldOf();
  world.subs.set("tx-top-1", { userId: USER, productId: PRODUCT, status: "CONSUMED" });
  for (let i = 0; i < 2; i++) {
    assert.equal((await notice(world, "PURCHASE", PRODUCT, "app.push.bot")).status, 200);
    assert.deepEqual(rowsOf(world, "PURCHASE").filter((row) => row.reference === "tx-top-1").map((row) => row.amount), [9_000_000]);
    assert.equal(await balance(world, BOUGHT), 36_000_000);
  }
});

test("a receipt for a cheaper product than the one claimed buys nothing", async () => {
  resetLimits();
  const world = worldOf();
  const writes: Array<string> = [];
  const request = new Request("https://core.example/api/v1/billing/iap/verify", {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "66666666-6666-4666-8666-666666666666" },
    body: JSON.stringify({ platform: "APP_STORE", productId: "ios.pro", signedTransaction: "jws" }),
  });
  const res = await handle(request, env, {
    query: (sql, params) => { if (sql.startsWith("UPDATE users")) {writes.push(sql);} return world.query(sql, params); },
    now: () => BOUGHT, stores: storesOf(PUSH_PACK, "app.push.mobile"),
  });
  assert.equal(res.status, 400);
  const body: Failure = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(body.error.details?.field, "productId");
  assert.deepEqual(writes, []);
  assert.equal(world.subs.size, 0);
  assert.equal(await balance(world, BOUGHT), 27_000_000);
});
