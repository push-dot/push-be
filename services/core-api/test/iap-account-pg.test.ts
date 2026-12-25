// Who an Apple purchase belongs to, on a migrated Postgres (BILLING_PG_URL). Receipts and notices are signed with a test chain
// and go through the real verification; only Apple's transaction lookup is faked.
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
const PACK = "push.credits.topup";
const PRO = 27_000_000;
const NOW = new Date();
const PERIOD_END = NOW.getTime() + 20 * 86_400_000;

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
    IAP_PRODUCT_PRO: "ios.pro", IAP_PRODUCT_ULTRA: "ios.ultra", IAP_PRODUCT_TOPUP: PACK,
  };
});
after(async () => { await db?.close(); });

type Sale = { id: string; product: string; token?: string; expires?: number; environment?: string };
const sale = (product: string, token?: string, extra: Partial<Sale> = {}): Sale => ({ id: crypto.randomUUID(), product, token, ...extra });
const pack = (token?: string, extra: Partial<Sale> = {}): Sale => sale(PACK, token, extra);
const subscription = (token?: string, extra: Partial<Sale> = {}): Sale => sale("ios.pro", token, { expires: PERIOD_END, ...extra });

const transaction = (it: Sale, key: CryptoKey = chain.privateKey): Promise<string> => jws({
  transactionId: it.id, originalTransactionId: it.id, productId: it.product, bundleId: BUNDLE, environment: it.environment ?? "Production",
  type: it.expires === undefined ? "Consumable" : "Auto-Renewable Subscription", expiresDate: it.expires, appAccountToken: it.token,
}, key, { x5c: chain.x5c });

/** The app reports a purchase. Apple's answer is `confirmed`, which the app's own copy need not match. */
const verify = async (user: Person, sent: Sale, confirmed: Sale = sent): Promise<{ status: number; code?: string }> => {
  resetLimits();
  const answer = await transaction(confirmed);
  const res = await db!.call(user, "POST", "/billing/iap/verify",
    { platform: "APP_STORE", productId: sent.product, signedTransaction: await transaction(sent) },
    { fetch: async () => Response.json({ signedTransactionInfo: answer }) }, { env });
  return { status: res.status, code: res.error?.code };
};

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows.map((row) => ({ ...row }));
const credits = async (user: Person): Promise<Array<number>> =>
  (await rows("SELECT amount_micro_credits FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id])).map((row) => Number(row.amount_micro_credits));
const owner = async (it: Sale): Promise<string | undefined> => {
  const [row] = await rows("SELECT user_id FROM iap_subscriptions WHERE original_transaction_id = $1", [it.id]);
  return row ? String(row.user_id) : undefined;
};
const planOf = async (user: Person): Promise<string> => String((await rows("SELECT plan FROM users WHERE id = $1", [user.id]))[0]?.plan);
const person = async (): Promise<Person> => db!.person("FREE");
/** What the 30 day purge leaves: no account, the purchase row without an owner. */
const purge = async (user: Person): Promise<void> => { await db!.pg.query("DELETE FROM users WHERE id = $1", [user.id]); };
const leave = async (user: Person): Promise<void> => { await db!.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [user.id]); };

type Notice = { status: number; code?: string };

/** Apple's server notification, signed as Apple signs it. */
const notify = async (type: string, it: Sale, shape: { bundle?: string; key?: CryptoKey; env?: Partial<CoreEnv> } = {}): Promise<Notice> => {
  resetLimits();
  const signedPayload = await jws(
    { notificationType: type, data: { bundleId: shape.bundle ?? BUNDLE, signedTransactionInfo: await transaction(it) } },
    shape.key ?? chain.privateKey, { x5c: chain.x5c });
  const res = await handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: JSON.stringify({ signedPayload }) }),
    { ...env, ...shape.env }, { query: async (sql, params = []) => sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : db!.pg.query(sql, params), transaction: (work) => db!.pg.transaction!(work) });
  const body = await res.text();
  return { status: res.status, code: res.status === 200 ? undefined : /"code":"(\w+)"/.exec(body)?.[1] };
};
const charge = (it: Sale): Promise<Notice> => notify("ONE_TIME_CHARGE", it);
const OK: Notice = { status: 200, code: undefined };

const rowStatus = async (it: Sale): Promise<string | undefined> => {
  const [row] = await rows("SELECT status FROM iap_subscriptions WHERE original_transaction_id = $1", [it.id]);
  return row ? String(row.status) : undefined;
};
const records = async (it: Sale): Promise<Array<string>> =>
  (await rows("SELECT detail FROM ops_alerts WHERE kind = 'iap_notice_unbooked' AND position($1 in detail) > 0", [it.id])).map((row) => String(row.detail));

test("a pack is booked once, whether the notice or the app comes first, and a repeated notice adds nothing", { skip: SKIP }, async () => {
  const user = await person();
  const [noticeFirst, appFirst] = [pack(user.id.toUpperCase()), pack(user.id)];
  assert.deepEqual(await charge(noticeFirst), OK);
  assert.deepEqual([await owner(noticeFirst), await rowStatus(noticeFirst), (await credits(user)).length], [user.id, "CONSUMED", 1]);
  assert.equal((await verify(user, noticeFirst)).status, 200);
  assert.equal((await verify(user, appFirst)).status, 200);
  assert.deepEqual(await charge(appFirst), OK);
  assert.deepEqual(await charge(appFirst), OK);
  const all = await credits(user);
  assert.equal(all.length, 2);
  assert.equal(all[0], all[1]);
  assert.deepEqual([await records(noticeFirst), await records(appFirst)], [[], []]);
});

test("the notice and the app at the same moment: always one ledger row and the credits once", { skip: SKIP }, async () => {
  for (let round = 0; round < 20; round += 1) {
    const user = await person();
    const [it, second] = [pack(user.id), pack(user.id)];
    const [notice, app, other] = await Promise.all([charge(it), verify(user, it), charge(second)]);
    assert.deepEqual([notice.status, app.status, other.status], [200, 200, 200]);
    // One row for each pack, and the balance runs on from one to the next.
    const ledger = await rows("SELECT amount_micro_credits, balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id]);
    assert.equal(ledger.length, 2);
    assert.equal(Number(ledger[1]?.balance_after), Number(ledger[0]?.amount_micro_credits) + Number(ledger[1]?.amount_micro_credits));
  }
});

test("a refund takes back a pack booked by the notice as one booked by the app", { skip: SKIP }, async () => {
  const [a, b] = [await person(), await person()];
  const [byNotice, byApp] = [pack(a.id), pack(b.id)];
  await charge(byNotice);
  await verify(b, byApp);
  for (const it of [byNotice, byApp]) {assert.deepEqual(await notify("REFUND", it), OK);}
  const taken = await credits(a);
  assert.equal(taken.length, 2);
  assert.equal(taken[0] + taken[1], 0);
  assert.deepEqual(await credits(b), taken);
  assert.deepEqual(await charge(byNotice), OK);
  assert.deepEqual([await rowStatus(byNotice), (await credits(a)).length], ["REFUNDED", 2]);
});

test("refunded before any booking: neither the late notice nor the app books it, and nothing is taken", { skip: SKIP }, async () => {
  for (const type of ["REFUND", "REVOKE"]) {
    const user = await person();
    assert.equal((await verify(user, pack(user.id))).status, 200);
    const it = pack(user.id);
    assert.deepEqual(await notify(type, it), OK);
    assert.deepEqual(await notify(type, it), OK);
    assert.deepEqual(await charge(it), OK);
    // Apple's own answer marks a refunded transaction.
    resetLimits();
    const revoked = await jws({ transactionId: it.id, originalTransactionId: it.id, productId: PACK, bundleId: BUNDLE, environment: "Production", type: "Consumable", appAccountToken: user.id, revocationDate: Date.now() }, chain.privateKey, { x5c: chain.x5c });
    const res = await db!.call(user, "POST", "/billing/iap/verify", { platform: "APP_STORE", productId: PACK, signedTransaction: await transaction(it) },
      { fetch: async () => Response.json({ signedTransactionInfo: revoked }) }, { env });
    assert.deepEqual([res.status, res.error?.code], [400, "VALIDATION_ERROR"]);
    assert.deepEqual([await rowStatus(it), await owner(it), (await credits(user)).length], ["REFUNDED", user.id, 1]);
  }
  const unnamed = pack();
  assert.deepEqual(await notify("REFUND", unnamed), OK);
  const [row] = await rows("SELECT user_id, detached_at FROM iap_subscriptions WHERE original_transaction_id = $1", [unnamed.id]);
  assert.equal(row?.user_id, null);
  assert.ok(row?.detached_at);
});

test("a notice with no account to book for leaves one record with product, transaction and reason", { skip: SKIP }, async () => {
  const [gone, leaving, holder, named] = [await person(), await person(), await person(), await person()];
  const held = pack(named.id);
  assert.equal((await verify(holder, { ...held, token: undefined })).status, 200);
  const cases: Array<[Sale, string]> = [
    [pack(), "no_account_name"], [pack(crypto.randomUUID()), "account_gone"], [pack(gone.id), "account_gone"], [pack(leaving.id), "account_gone"], [held, "other_account"],
  ];
  await purge(gone);
  await leave(leaving);
  for (const [it, reason] of cases) {
    assert.deepEqual(await Promise.all([charge(it), charge(it)]), [OK, OK], reason);
    assert.deepEqual(await records(it), [`product=${PACK} transaction=${it.id} reason=${reason}`]);
  }
  assert.deepEqual([await credits(leaving), await credits(named)], [[], []]);
});

test("a notice with a wrong signature, app or product is refused and nothing is booked", { skip: SKIP }, async () => {
  const user = await person();
  const stranger = await appleChain();
  const it = pack(user.id);
  const refusals = [
    await notify("ONE_TIME_CHARGE", it, { key: stranger.privateKey }),
    await notify("ONE_TIME_CHARGE", it, { bundle: "other.app" }),
    await charge({ ...it, product: "ios.unknown" }),
    await charge({ ...it, product: "ios.pro" }),
  ];
  assert.deepEqual(refusals.map((res) => res.status), [400, 400, 400, 400]);
  assert.deepEqual([await rowStatus(it), await credits(user), await records(it)], [undefined, [], []]);
});

test("a sandbox notice books only for an allowed account and records nothing otherwise", { skip: SKIP }, async () => {
  const user = await person();
  const it = pack(user.id, { environment: "Sandbox" });
  assert.deepEqual(await charge(it), OK);
  assert.deepEqual([await rowStatus(it), await records(it)], [undefined, []]);
  assert.deepEqual(await notify("ONE_TIME_CHARGE", it, { env: { STORE_SANDBOX_USER_IDS: user.id } }), OK);
  assert.deepEqual([await rowStatus(it), (await credits(user)).length], ["CONSUMED", 1]);
});

test("a purchase without a name, or naming the caller in capitals, is the caller's", { skip: SKIP }, async () => {
  for (const named of [false, true]) {
    const user = await person();
    const it = pack(named ? user.id.toUpperCase() : undefined);
    assert.deepEqual(await verify(user, it), { status: 200, code: undefined });
    assert.equal(await owner(it), user.id);
    assert.equal((await credits(user)).length, 1);
  }
});

test("a purchase naming another live account is refused and nothing is written, whatever the app sent", { skip: SKIP }, async () => {
  const [buyer, other] = [await person(), await person()];
  for (const it of [subscription(buyer.id), pack(buyer.id)]) {
    assert.deepEqual(await verify(other, { ...it, token: other.id }, it), { status: 409, code: "PURCHASE_OTHER_ACCOUNT" });
    assert.equal(await owner(it), undefined);
  }
  assert.deepEqual([await credits(other), await planOf(other)], [[], "FREE"]);
  assert.deepEqual(await verify(other, subscription("not-a-uuid")), { status: 200, code: undefined }, "a name that is no UUID counts as none");
});

test("a subscription of a purged account moves over: the plan at once, no second credits, then the next period", { skip: SKIP }, async () => {
  const [gone, heir] = [await person(), await person()];
  const it = subscription(gone.id);
  assert.equal((await verify(gone, it)).status, 200);
  await purge(gone);
  assert.deepEqual(await verify(heir, it), { status: 200, code: undefined });
  assert.equal(await owner(it), heir.id);
  assert.equal((await rows("SELECT detached_at FROM iap_subscriptions WHERE original_transaction_id = $1", [it.id]))[0]?.detached_at, null);
  assert.equal(await planOf(heir), "PRO");
  assert.equal((await verify(heir, it)).status, 200);
  assert.deepEqual(await credits(heir), [0]);
  assert.equal((await verify(heir, { ...it, expires: PERIOD_END + 30 * 86_400_000 })).status, 200);
  assert.deepEqual(await credits(heir), [0, PRO]);
});

test("a subscription of an account being deleted moves over and that account drops to FREE", { skip: SKIP }, async () => {
  const [leaving, heir] = [await person(), await person()];
  const it = subscription(leaving.id);
  assert.equal((await verify(leaving, it)).status, 200);
  await leave(leaving);
  assert.equal((await verify(heir, it)).status, 200);
  assert.deepEqual([await owner(it), await planOf(heir), await planOf(leaving)], [heir.id, "PRO", "FREE"]);
});

test("a subscription of a gone account that was never reported gives the caller its credits", { skip: SKIP }, async () => {
  const heir = await person();
  assert.equal((await verify(heir, subscription(crypto.randomUUID()))).status, 200);
  assert.deepEqual(await credits(heir), [PRO]);
});

test("a credit pack of a gone or leaving account is refused", { skip: SKIP }, async () => {
  const [gone, leaving, other] = [await person(), await person(), await person()];
  const its = [pack(gone.id), pack(leaving.id)];
  await purge(gone);
  await leave(leaving);
  for (const it of its) {
    assert.deepEqual(await verify(other, it), { status: 409, code: "PURCHASE_OTHER_ACCOUNT" });
    assert.equal(await owner(it), undefined);
  }
  assert.deepEqual(await credits(other), []);
});

test("two accounts taking over one subscription at the same moment: exactly one wins", { skip: SKIP }, async () => {
  for (const state of ["purged", "leaving", "never reported"]) {
    for (let round = 0; round < 5; round += 1) {
      const [buyer, first, second] = [await person(), await person(), await person()];
      const it = subscription(buyer.id);
      if (state !== "never reported") {assert.equal((await verify(buyer, it)).status, 200);}
      await (state === "leaving" ? leave(buyer) : purge(buyer));
      const results = await Promise.all([verify(first, it), verify(second, it)]);
      assert.deepEqual(results.map((res) => String(res.code ?? res.status)).sort((a, b) => a.localeCompare(b)), ["200", "PURCHASE_OTHER_ACCOUNT"], state);
      const winner = results[0].status === 200 ? first : second;
      assert.equal(await owner(it), winner.id, state);
      assert.equal(await planOf(winner === first ? second : first), "FREE", state);
    }
  }
});
