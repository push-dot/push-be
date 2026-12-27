// Test purchases of the App Store in production: who may make them, and what becomes of a plan that was granted by hand.
// On a migrated Postgres (BILLING_PG_URL); receipts and notices are signed with a test chain.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { appleChain, b64std, jws } from "../test-support/apple-chain.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const BUNDLE = "app.push.mobile";
const PRO = 27_000_000;
const DAY = 86_400_000;
const PERIOD_END = Date.now() + 20 * DAY;

let db: BotsPg | undefined;
let chain: Awaited<ReturnType<typeof appleChain>>;
let env: CoreEnv;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  chain = await appleChain();
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = b64std(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey)));
  env = {
    APP_ENV: "production", PAYMENTS_ENABLED: "1", APPLE_BUNDLE_ID: BUNDLE, APPLE_ROOT_PEM: chain.rootPem,
    APPLE_IAP_KEY: pkcs8, APPLE_IAP_KEY_ID: "key", APPLE_ISSUER_ID: "issuer",
    IAP_PRODUCT_PRO: "ios.pro", IAP_PRODUCT_ULTRA: "ios.ultra",
  };
});
after(async () => { await db?.close(); });

// One signed transaction: `id` is the subscription (originalTransactionId), `tx` one period of it.
type Sale = { id: string; tx: string; product: string; token?: string; expires: number; environment?: string; revoked?: number };
const sale = (token?: string, extra: Partial<Sale> = {}): Sale => ({ id: crypto.randomUUID(), tx: crypto.randomUUID(), product: "ios.pro", token, expires: PERIOD_END, ...extra });
const test_ = (user: Person, extra: Partial<Sale> = {}): Sale => sale(user.id, { environment: "Sandbox", ...extra });

const transaction = (it: Sale): Promise<string> => jws({
  transactionId: it.tx, originalTransactionId: it.id, productId: it.product, bundleId: BUNDLE, environment: it.environment ?? "Production",
  type: "Auto-Renewable Subscription", expiresDate: it.expires, appAccountToken: it.token, revocationDate: it.revoked,
}, chain.privateKey, { x5c: chain.x5c });

const verify = async (user: Person, it: Sale, extra: Partial<CoreEnv> = {}): Promise<string | number> => {
  resetLimits();
  const answer = await transaction(it);
  const res = await db!.call(user, "POST", "/billing/iap/verify", { platform: "APP_STORE", productId: it.product, signedTransaction: answer },
    { fetch: async () => Response.json({ signedTransactionInfo: answer }) }, { env: { ...env, ...extra } });
  return res.error?.code ?? res.status;
};

const notify = async (type: string, it: Sale, extra: Partial<CoreEnv> = {}): Promise<number> => {
  resetLimits();
  const signedPayload = await jws({ notificationType: type, data: { bundleId: BUNDLE, signedTransactionInfo: await transaction(it) } },
    chain.privateKey, { x5c: chain.x5c });
  const res = await handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: JSON.stringify({ signedPayload }) }),
    { ...env, ...extra }, { query: async (sql, params = []) => sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : db!.pg.query(sql, params), transaction: (work) => db!.pg.transaction!(work) });
  await res.text();
  return res.status;
};
const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows.map((row) => ({ ...row }));
const iso = (value: unknown): string | null => value === null || value === undefined ? null : new Date(String(value instanceof Date ? value.toISOString() : value)).toISOString();
const account = async (user: Person) => {
  const [row] = await rows("SELECT plan, period_ends_at FROM users WHERE id = $1", [user.id]);
  return [String(row?.plan), iso(row?.period_ends_at)];
};
const bought = async (it: Sale) => (await rows("SELECT 1 FROM iap_subscriptions WHERE original_transaction_id = $1", [it.id])).length;
const phoneOf = async (user: Person): Promise<string> => String((await rows("SELECT phone FROM users WHERE id = $1", [user.id]))[0]?.phone);
const listed = async (user: Person): Promise<Partial<CoreEnv>> => ({ STORE_SANDBOX_PHONES: `+820000000000, ${await phoneOf(user)}` });
const review = async (user: Person): Promise<Partial<CoreEnv>> => ({ BOT_REVIEW_PHONE: await phoneOf(user), BOT_REVIEW_CODE: "123456" });

for (const [name, allow] of [["the review phone", review], ["a listed phone", listed]] as const) {
  test(`${name} makes a test purchase, by verify and by notice, also from an account made again`, { skip: SKIP }, async () => {
    const user = await db!.person("FREE");
    const extra = await allow(user);
    assert.equal(await verify(user, test_(user), extra), 200);
    const phone = await phoneOf(user);
    await rows("UPDATE users SET phone = NULL WHERE id = $1", [user.id]);
    const again = await db!.person("FREE");
    await rows("UPDATE users SET phone = $2 WHERE id = $1", [again.id, phone]);
    const unreported = test_(again);
    assert.equal(await notify("SUBSCRIBED", unreported, extra), 200);
    assert.deepEqual([await bought(unreported), (await account(again))[0]], [1, "PRO"]);
    assert.equal(await verify(again, test_(again), extra), 200);
  });
}

test("a stranger, a staff phone, an account without a phone and an unknown one are refused at each of the four places", { skip: SKIP }, async () => {
  const [stranger, staff, silent, friend] = [await db!.person("PRO"), await db!.person("FREE"), await db!.person("FREE"), await db!.person("FREE")];
  await rows("UPDATE users SET phone = NULL WHERE id = $1", [silent.id]);
  const extra: Partial<CoreEnv> = { ...await listed(friend), BOT_STAFF_PHONES: await phoneOf(staff) };
  for (const user of [stranger, staff, silent, { id: crypto.randomUUID(), plan: "FREE" }]) {
    const before = await account(user);
    const [bySubscribed, byRefund] = [test_(user), test_(user, { revoked: Date.now() })];
    if (user.id === stranger.id || user.id === staff.id || user.id === silent.id) {assert.equal(await verify(user, test_(user), extra), "VALIDATION_ERROR");}
    await notify("SUBSCRIBED", bySubscribed, extra);
    await notify("REFUND", byRefund, extra);
    assert.deepEqual([await bought(bySubscribed), await bought(byRefund), await account(user)], [0, 0, before]);
  }
  // A renewal of a subscription that is on file books nothing once the phone is no longer listed.
  const held = test_(friend);
  assert.equal(await verify(friend, held, extra), 200);
  await rows("UPDATE users SET plan = 'FREE' WHERE id = $1", [friend.id]);
  await notify("DID_RENEW", { ...held, expires: PERIOD_END + DAY });
  assert.equal((await account(friend))[0], "FREE");
});

const GRANT_END = new Date(Date.now() + 200 * DAY).toISOString();
const granted = async (): Promise<Person> => {
  const user = await db!.person("PRO");
  await rows("UPDATE users SET period_ends_at = $2 WHERE id = $1", [user.id, GRANT_END]);
  return user;
};
const lapse = async (user: Person): Promise<void> => {
  await rows("UPDATE iap_subscriptions SET expires_at = now() - interval '30 days' WHERE user_id = $1", [user.id]);
  await rows("UPDATE users SET period_ends_at = now() - interval '30 days' WHERE id = $1", [user.id]);
  resetLimits();
  assert.equal((await db!.call(user, "GET", "/billing", undefined, {}, { env })).status, 200);
};
const monthly = async (user: Person) => (await rows("SELECT amount_micro_credits FROM billing_ledger WHERE user_id = $1 AND reference_id LIKE 'monthly:%'", [user.id])).map((row) => Number(row.amount_micro_credits));

type Ending = [string, (user: Person, it: Sale) => Promise<void>];
const ENDINGS: Array<Ending> = [
  ["an EXPIRED notice", async (_user, it) => { await notify("EXPIRED", it, listedNow); }],
  ["a refund", async (_user, it) => { await notify("REFUND", { ...it, revoked: Date.now() }, listedNow); }],
  ["no notice at all", (user) => lapse(user)],
  ["an upgrade to ULTRA and its end", async (user, it) => {
    const higher = { ...it, id: crypto.randomUUID(), tx: crypto.randomUUID(), product: "ios.ultra", expires: PERIOD_END + DAY };
    assert.equal(await verify(user, higher, listedNow), 200);
    assert.equal((await account(user))[0], "ULTRA");
    await notify("EXPIRED", higher, listedNow);
    if (higher.environment === "Sandbox") {assert.deepEqual(await account(user), ["PRO", GRANT_END]);}
    await notify("EXPIRED", it, listedNow);
  }],
];
let listedNow: Partial<CoreEnv> = {};

for (const [name, end] of ENDINGS) {
  test(`a granted plan is back after a test purchase ends by ${name}`, { skip: SKIP }, async () => {
    const user = await granted();
    listedNow = await listed(user);
    const it = test_(user);
    assert.equal(await verify(user, it, listedNow), 200);
    assert.equal(await verify(user, it, listedNow), 200);
    await end(user, it);
    assert.deepEqual(await account(user), ["PRO", GRANT_END]);
    resetLimits();
    assert.equal((await db!.call(user, "GET", "/billing", undefined, {}, { env })).status, 200);
    assert.deepEqual(await monthly(user), [PRO]);
  });

  test(`a real purchase ends in FREE by ${name}, over a granted plan too`, { skip: SKIP }, async () => {
    const user = await granted();
    listedNow = {};
    const it = sale(user.id);
    assert.equal(await verify(user, it), 200);
    await end(user, it);
    assert.equal((await account(user))[0], "FREE");
    assert.deepEqual(await rows("SELECT 1 FROM iap_subscriptions WHERE user_id = $1 AND plan_before IS NOT NULL", [user.id]), []);
  });
}

test("a test purchase of an account without a plan ends in FREE", { skip: SKIP }, async () => {
  const user = await db!.person("FREE");
  const extra = await listed(user);
  const it = test_(user);
  assert.equal(await verify(user, it, extra), 200);
  await notify("EXPIRED", it, extra);
  assert.equal((await account(user))[0], "FREE");
});

test("a test purchase that moves from a deleted account takes no granted plan with it", { skip: SKIP }, async () => {
  const [gone, next] = [await granted(), await db!.person("FREE")];
  const extra = { STORE_SANDBOX_PHONES: `${await phoneOf(gone)},${await phoneOf(next)}` };
  const it = test_(gone, { expires: Date.now() + DAY });
  assert.equal(await verify(gone, it, extra), 200);
  await rows("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [gone.id]);
  assert.equal(await verify(next, it, extra), 200);
  assert.deepEqual(await account(gone), ["PRO", GRANT_END]);
  await notify("EXPIRED", it, extra);
  assert.equal((await account(next))[0], "FREE");
});
