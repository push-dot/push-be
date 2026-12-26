// Store purchases and their notices: a test purchase outside the allowed users gives nothing, and a notice books or takes
// back only what its own row bought. On a migrated Postgres (BILLING_PG_URL), receipts signed with a test chain.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { storeNote } from "../src/routes/billing.ts";
import { appleChain, b64std, jws } from "../test-support/apple-chain.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import { routeCtx } from "../test-support/route-ctx.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const BUNDLE = "app.push.mobile";
const PACK = 9_000_000;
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
    IAP_PRODUCT_TOPUP: "push.credits.topup", IAP_BOT_PRODUCT_TOPUP: "push.bot.credits.topup",
  };
});
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows.map((row) => ({ ...row }));

/** Everything of a person that a purchase or a notice can change. */
const state = async (user: Person) => ({
  account: await sql("SELECT plan, subscription_status, period_ends_at FROM users WHERE id = $1", [user.id]),
  ledger: await sql("SELECT type, reference_id, amount_micro_credits::int AS amount FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id]),
  purchases: await sql("SELECT original_transaction_id, product_id, status, expires_at FROM iap_subscriptions WHERE user_id = $1 ORDER BY original_transaction_id", [user.id]),
});
const amounts = async (user: Person): Promise<Array<number>> => (await state(user)).ledger.map((row) => Number(row.amount));

type Sale = { id: string; tx: string; expires: number };
const sale = (): Sale => ({ id: randomUUID(), tx: randomUUID(), expires: PERIOD_END });
const transaction = (user: Person, it: Sale): Promise<string> => jws({
  transactionId: it.tx, originalTransactionId: it.id, productId: "ios.pro", bundleId: BUNDLE, environment: "Sandbox",
  type: "Auto-Renewable Subscription", expiresDate: it.expires, appAccountToken: user.id,
}, chain.privateKey, { x5c: chain.x5c });
const allowing = (...users: Array<Person>): CoreEnv => ({ ...env, STORE_SANDBOX_USER_IDS: users.map((user) => user.id).join(",") });

const verify = async (user: Person, it: Sale, using: CoreEnv): Promise<string | number> => {
  resetLimits();
  const signed = await transaction(user, it);
  const res = await db!.call(user, "POST", "/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: signed },
    { fetch: async () => Response.json({ signedTransactionInfo: signed }) }, { env: using });
  return res.error?.code ?? res.status;
};
const notify = async (user: Person, type: string, it: Sale, using: CoreEnv): Promise<number> => {
  resetLimits();
  const signedPayload = await jws({ notificationType: type, data: { bundleId: BUNDLE, signedTransactionInfo: await transaction(user, it) } },
    chain.privateKey, { x5c: chain.x5c });
  const res = await handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: JSON.stringify({ signedPayload }) }),
    using, { query: async (text, params = []) => text.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : db!.pg.query(text, params), transaction: db!.pg.transaction });
  await res.text();
  return res.status;
};

test("a test purchase outside the allowed users gives no plan and no credits, and its refund notice changes nothing", skip, async () => {
  const [allowed, stranger] = [await db!.person("FREE"), await db!.person("FREE")];
  assert.equal(await verify(allowed, sale(), allowing(allowed)), 200);
  const [theirs, mine] = [await state(allowed), await state(stranger)];
  const it = sale();
  assert.equal(await verify(stranger, it, allowing(allowed)), "VALIDATION_ERROR");
  assert.equal(await notify(stranger, "REFUND", it, allowing(allowed)), 200);
  assert.deepEqual([await state(allowed), await state(stranger)], [theirs, mine]);
});

test("a renewal of a test purchase gives nothing once its account is not allowed any more", skip, async () => {
  const [stays, leaves] = [await db!.person("FREE"), await db!.person("FREE")];
  const [kept, dropped] = [sale(), sale()];
  assert.equal(await verify(stays, kept, allowing(stays)), 200);
  assert.equal(await verify(leaves, dropped, allowing(leaves)), 200);
  const before_ = await state(leaves);
  for (const [user, it] of [[stays, kept], [leaves, dropped]] as const) {
    assert.equal(await notify(user, "DID_RENEW", { ...it, tx: randomUUID(), expires: PERIOD_END + 30 * DAY }, allowing(stays)), 200);
  }
  // A later test period books a row of no credits.
  assert.deepEqual(await amounts(stays), [PRO, 0]);
  assert.deepEqual(await state(leaves), before_);
});

test("with no product configured a purchase answers misconfigured and stores nothing", skip, async () => {
  const [one, two] = [await db!.person("FREE"), await db!.person("FREE")];
  const before_ = [await state(one), await state(two)];
  const none = { ...allowing(one), IAP_PRODUCT_PRO: "", IAP_PRODUCT_ULTRA: "", IAP_PRODUCT_TOPUP: "", IAP_BOT_PRODUCT_TOPUP: "" };
  assert.equal(await verify(one, sale(), none), "BILLING_MISCONFIGURED");
  assert.deepEqual([await state(one), await state(two)], before_);
});

const row = async (user: Person, product: string, status = "CONSUMED"): Promise<string> => {
  const reference = randomUUID();
  await sql(
    "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES (gen_random_uuid(), $1, 'APP_STORE', $2, $3, $4)",
    [user.id, reference, product, status]);
  return reference;
};
const bought = async (user: Person, amount: number, reference: string): Promise<void> => {
  await sql(
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', $2, COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1), 0) + $2, $3, now())",
    [user.id, amount, reference]);
};
const note = async (type: string, reference: string, product: string): Promise<void> => {
  await storeNote(routeCtx({ query: db!.pg.query }, env), type, reference, product, null, false, false);
};

test("a refunded bot pack that is spent takes nothing from the newer pack", skip, async () => {
  const [mine, other] = [await db!.person("PRO"), await db!.person("PRO")];
  const pack = async (user: Person): Promise<string> => {
    const reference = await row(user, "push.bot.credits.topup");
    await bought(user, PACK, reference);
    return reference;
  };
  const older = await pack(mine);
  await pack(mine);
  await pack(other);
  await sql(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source) VALUES (gen_random_uuid(), $1, 'OPENROUTER', 'm', true, 0, 0, 15000000, 'SETTLED', now(), 'chat')",
    [mine.id]);
  const before_ = await state(other);
  await note("REFUND", older, "push.bot.credits.topup");
  assert.deepEqual(await amounts(mine), [PACK, PACK, 0]);
  assert.deepEqual(await state(other), before_);
});

test("a refund of a pack that was never booked takes nothing, whatever another account booked under its number", skip, async () => {
  const [mine, other] = [await db!.person("PRO"), await db!.person("PRO")];
  await bought(mine, PACK, "plan");
  const reference = await row(mine, "push.credits.topup");
  await bought(other, PACK, reference);
  const before_ = await state(other);
  await note("REFUND", reference, "push.credits.topup");
  assert.deepEqual(await amounts(mine), [PACK]);
  assert.deepEqual(await state(other), before_);
});

test("a purchase notice for a replaced row books nothing", skip, async () => {
  const [replaced, held] = [await db!.person("FREE"), await db!.person("FREE")];
  const [old, live] = [await row(replaced, "push.credits.topup", "REPLACED"), await row(held, "push.credits.topup")];
  await note("PURCHASE", live, "push.credits.topup");
  const [theirs, mine] = [await state(held), await state(replaced)];
  await note("PURCHASE", old, "push.credits.topup");
  assert.deepEqual([await state(held), await state(replaced)], [theirs, mine]);
  assert.deepEqual(await amounts(held), [PACK]);
});
