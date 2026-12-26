// The subscription Apple reports when the app never did, on a migrated Postgres (BILLING_PG_URL). Receipts and notices are
// signed with a test chain and go through the real verification; only Apple's transaction lookup is faked.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { appleChain, b64std, jws } from "../test-support/apple-chain.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const BUNDLE = "app.push.mobile";
const PRO = 27_000_000;
const ULTRA = 108_000_000;
const DAY = 86_400_000;
const PERIOD_END = Date.now() + 20 * DAY;
const NEXT_END = PERIOD_END + 30 * DAY;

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
const renewal = (of: Sale, extra: Partial<Sale> = {}): Sale => ({ ...of, tx: crypto.randomUUID(), expires: NEXT_END, ...extra });
const upgrade = (of: Sale): Sale => renewal(of, { product: "ios.ultra", expires: PERIOD_END + 10 * DAY });

const transaction = (it: Sale): Promise<string> => jws({
  transactionId: it.tx, originalTransactionId: it.id, productId: it.product, bundleId: BUNDLE, environment: it.environment ?? "Production",
  type: "Auto-Renewable Subscription", expiresDate: it.expires, appAccountToken: it.token, revocationDate: it.revoked,
}, chain.privateKey, { x5c: chain.x5c });

const verify = async (user: Person, it: Sale): Promise<string | number> => {
  resetLimits();
  const answer = await transaction(it);
  const res = await db!.call(user, "POST", "/billing/iap/verify", { platform: "APP_STORE", productId: it.product, signedTransaction: answer },
    { fetch: async () => Response.json({ signedTransactionInfo: answer }) }, { env });
  return res.error?.code ?? res.status;
};

const notify = async (type: string, it: Sale, subtype?: string, extraEnv: Partial<CoreEnv> = {}, on?: Side): Promise<number> => {
  resetLimits();
  const signedPayload = await jws({ notificationType: type, subtype, data: { bundleId: BUNDLE, signedTransactionInfo: await transaction(it) } },
    chain.privateKey, { x5c: chain.x5c });
  const res = await handle(new Request("https://core.example/api/v1/billing/webhook/app-store", { method: "POST", body: JSON.stringify({ signedPayload }) }),
    { ...env, ...extraEnv }, { query: async (sql, params = []) => sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : (on?.wrap(db!.pg.query) ?? db!.pg.query)(sql, params), transaction: on?.deps.transaction ?? ((work) => db!.pg.transaction!(work)) });
  await res.text();
  return res.status;
};
const ok = async (type: string, it: Sale, subtype?: string): Promise<void> => { assert.equal(await notify(type, it, subtype), 200, `${type} ${subtype ?? ""}`); };

const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows.map((row) => ({ ...row }));
const credits = async (user: Person): Promise<Array<number>> =>
  (await rows("SELECT amount_micro_credits FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id])).map((row) => Number(row.amount_micro_credits));
const iso = (value: unknown): string | null => value === null || value === undefined ? null : new Date(String(value instanceof Date ? value.toISOString() : value)).toISOString();
const account = async (user: Person) => {
  const [row] = await rows("SELECT plan, period_ends_at FROM users WHERE id = $1", [user.id]);
  return [String(row?.plan), iso(row?.period_ends_at)];
};
const stored = async (it: Sale) => {
  const [row] = await rows("SELECT user_id, product_id, expires_at, status FROM iap_subscriptions WHERE original_transaction_id = $1", [it.id]);
  return row ? [String(row.user_id), String(row.product_id), iso(row.expires_at), String(row.status)] : undefined;
};
const on = (user: Person, it: Sale, status = "ACTIVE") => [user.id, it.product, new Date(it.expires).toISOString(), status];
const planOn = (plan: string, it: Sale) => [plan, new Date(it.expires).toISOString()];
const records = async (it: Sale): Promise<Array<string>> =>
  (await rows("SELECT detail FROM ops_alerts WHERE kind = 'iap_notice_unbooked' AND position($1 in detail) > 0", [it.id])).map((row) => String(row.detail));
const person = async (): Promise<Person> => db!.person("FREE");
const purge = async (user: Person): Promise<void> => { await db!.pg.query("DELETE FROM users WHERE id = $1", [user.id]); };
const leave = async (user: Person): Promise<void> => { await db!.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [user.id]); };

test("A: a subscription the app never reported gives the named account the plan and the period's credits", { skip: SKIP }, async () => {
  for (const type of ["SUBSCRIBED", "DID_RENEW"]) {
    const user = await person();
    const it = sale(user.id.toUpperCase());
    await ok(type, it);
    assert.deepEqual([await stored(it), await account(user), await credits(user), await records(it)], [on(user, it), planOn("PRO", it), [PRO], []], type);
  }
});

test("A: no name or no account to give it to leaves one record and nothing else", { skip: SKIP }, async () => {
  const [gone, leaving] = [await person(), await person()];
  const cases: Array<[Sale, string]> = [[sale(), "no_account_name"], [sale(crypto.randomUUID()), "account_gone"], [sale(gone.id), "account_gone"], [sale(leaving.id), "account_gone"]];
  await purge(gone);
  await leave(leaving);
  for (const [it, reason] of cases) {
    await ok("SUBSCRIBED", it);
    await ok("SUBSCRIBED", it);
    assert.deepEqual([await stored(it), await records(it)], [undefined, [`product=ios.pro transaction=${it.id} reason=${reason}`]]);
  }
  assert.deepEqual(await credits(leaving), []);
});

test("A: sandbox books only for an allowed account; an ended period books nothing", { skip: SKIP }, async () => {
  const user = await person();
  const it = sale(user.id, { environment: "Sandbox" });
  const ended = sale(user.id, { expires: Date.now() - DAY });
  await ok("SUBSCRIBED", it);
  await ok("SUBSCRIBED", ended);
  assert.deepEqual([await stored(it), await stored(ended), await records(it), await records(ended), await credits(user)], [undefined, undefined, [], [], []]);
  assert.equal(await notify("SUBSCRIBED", it, undefined, { STORE_SANDBOX_USER_IDS: user.id }), 200);
  assert.deepEqual([await stored(it), await credits(user)], [on(user, it), [PRO]]);
});

test("B: the credits come once: notice then app, app then notice, notice twice", { skip: SKIP }, async () => {
  const [a, b, c] = [await person(), await person(), await person()];
  const [x, y, z] = [sale(a.id), sale(b.id), sale(c.id)];
  await ok("SUBSCRIBED", x);
  assert.equal(await verify(a, x), 200);
  assert.equal(await verify(b, y), 200);
  await ok("SUBSCRIBED", y);
  await ok("SUBSCRIBED", z);
  await ok("SUBSCRIBED", z);
  for (const [user, it] of [[a, x], [b, y], [c, z]] as const) {assert.deepEqual([await stored(it), await credits(user)], [on(user, it), [PRO]]);}
});

test("B: the notice and the app at the same moment: one row, the credits once", { skip: SKIP }, async () => {
  for (let round = 0; round < 20; round += 1) {
    const user = await person();
    const it = sale(user.id);
    assert.deepEqual(await Promise.all([notify("SUBSCRIBED", it), verify(user, it)]), [200, 200]);
    assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, it), planOn("PRO", it), [PRO]]);
  }
});

test("B: two notices at the same moment: one row, the credits once", { skip: SKIP }, async () => {
  for (let round = 0; round < 20; round += 1) {
    const user = await person();
    const it = sale(user.id);
    assert.deepEqual(await Promise.all([notify("SUBSCRIBED", it), notify("SUBSCRIBED", it)]), [200, 200]);
    assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, it), planOn("PRO", it), [PRO]]);
  }
});

test("C: the app under another account is refused as for any held purchase", { skip: SKIP }, async () => {
  const [named, other] = [await person(), await person()];
  const it = sale(named.id);
  await ok("SUBSCRIBED", it);
  assert.equal(await verify(other, it), "PURCHASE_OTHER_ACCOUNT");
  // The app's copy without the name: the row is held all the same.
  assert.equal(await verify(other, { ...it, token: undefined }), "CONFLICT");
  assert.deepEqual([await stored(it), await credits(other)], [on(named, it), []]);
});

test("D: an upgrade reported by Apple does what the app's report of it does", { skip: SKIP }, async () => {
  const [app, apple, unreported] = [await person(), await person(), await person()];
  const [a, b, c] = [sale(app.id), sale(apple.id), sale(unreported.id)];
  assert.equal(await verify(app, a), 200);
  assert.equal(await verify(app, upgrade(a)), 200);
  assert.deepEqual(await credits(app), [PRO, ULTRA]);

  assert.equal(await verify(apple, b), 200);
  const up = upgrade(b);
  await ok("DID_CHANGE_RENEWAL_PREF", up, "UPGRADE");
  assert.deepEqual([await stored(b), await account(apple), await credits(apple)], [on(apple, up), planOn("ULTRA", up), [PRO, ULTRA]]);
  await ok("DID_CHANGE_RENEWAL_PREF", up, "UPGRADE");
  assert.equal(await verify(apple, up), 200);
  assert.deepEqual(await credits(apple), [PRO, ULTRA]);

  // The app never reported anything, and the SUBSCRIBED of the first period comes after the upgrade.
  const first = upgrade(c);
  await ok("DID_CHANGE_RENEWAL_PREF", first, "UPGRADE");
  await ok("SUBSCRIBED", c);
  assert.deepEqual([await stored(c), await account(unreported), await credits(unreported)], [on(unreported, first), planOn("ULTRA", first), [ULTRA]]);
});

test("D: a downgrade or going back changes nothing until the next renewal", { skip: SKIP }, async () => {
  const user = await person();
  const it = sale(user.id, { product: "ios.ultra" });
  await ok("SUBSCRIBED", it);
  const next = renewal(it, { product: "ios.pro" });
  await ok("DID_CHANGE_RENEWAL_PREF", next, "DOWNGRADE");
  await ok("DID_CHANGE_RENEWAL_PREF", next);
  assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, it), planOn("ULTRA", it), [ULTRA]]);
  await ok("DID_RENEW", next);
  assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, next), planOn("PRO", next), [ULTRA, PRO]]);
});

test("E: refund, revoke and expiry end a row made by a notice as one made by the app", { skip: SKIP }, async () => {
  for (const type of ["REFUND", "REVOKE", "EXPIRED", "GRACE_PERIOD_EXPIRED"]) {
    const [a, b] = [await person(), await person()];
    const [x, y] = [sale(a.id), sale(b.id)];
    await ok("SUBSCRIBED", x);
    assert.equal(await verify(b, y), 200);
    for (const it of [x, y]) {await ok(type, it);}
    assert.deepEqual([await stored(x), await account(a), await credits(a)], [on(a, x, "CANCELED"), planOn("FREE", x), [PRO]], type);
    assert.deepEqual([await stored(y), await account(b), await credits(b)], [on(b, y, "CANCELED"), planOn("FREE", y), [PRO]], type);
  }
});

test("F: an older grant after a newer renewal moves nothing back", { skip: SKIP }, async () => {
  const user = await person();
  const old = sale(user.id, { product: "ios.ultra" });
  const next = renewal(old, { product: "ios.pro" });
  await ok("DID_RENEW", next);
  for (const type of ["SUBSCRIBED", "DID_RENEW"]) {await ok(type, old);}
  assert.deepEqual([await stored(old), await account(user), await credits(user)], [on(user, next), planOn("PRO", next), [PRO]]);
});

test("F: the expiry or refund of an older period leaves the newer paid one", { skip: SKIP }, async () => {
  for (const type of ["EXPIRED", "GRACE_PERIOD_EXPIRED", "REFUND", "REVOKE"]) {
    const user = await person();
    const old = sale(user.id);
    const next = renewal(old);
    await ok("SUBSCRIBED", old);
    await ok("DID_RENEW", next);
    await ok(type, old);
    assert.deepEqual([await stored(old), await account(user), await credits(user)], [on(user, next), planOn("PRO", next), [PRO, PRO]], type);
  }
});

test("F: a grant repeated after its period ended or was refunded gives nothing back", { skip: SKIP }, async () => {
  for (const type of ["EXPIRED", "REFUND"]) {
    const user = await person();
    const it = sale(user.id);
    await ok("SUBSCRIBED", it);
    await ok(type, it);
    await ok("SUBSCRIBED", it);
    await ok("DID_RENEW", it);
    assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, it, "CANCELED"), planOn("FREE", it), [PRO]], type);
    // A later period of the same subscription is paid for and counts.
    const again = renewal(it);
    await ok("SUBSCRIBED", again);
    assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, again), planOn("PRO", again), [PRO, PRO]], type);
  }
});

test("F: a refund before the purchase was booked: the late notice and the app give nothing", { skip: SKIP }, async () => {
  for (const type of ["REFUND", "REVOKE"]) {
    const user = await person();
    // A plan that did not come from this purchase stays.
    await db!.pg.query("UPDATE users SET plan = 'ULTRA' WHERE id = $1", [user.id]);
    const it = sale(user.id);
    await ok(type, it);
    await ok(type, it);
    await ok("SUBSCRIBED", it);
    assert.equal(await verify(user, { ...it, revoked: Date.now() }), "VALIDATION_ERROR");
    assert.deepEqual([await stored(it), await account(user), await credits(user), await records(it)], [on(user, it, "CANCELED"), ["ULTRA", null], [], []], type);
    const again = renewal(it);
    await ok("SUBSCRIBED", again);
    assert.deepEqual([await stored(it), await account(user), await credits(user)], [on(user, again), planOn("PRO", again), [PRO]], type);
  }
  // Without a name no row is kept, so whoever subscribes again is not shut out.
  const unnamed = sale();
  await ok("REFUND", unnamed);
  assert.equal(await stored(unnamed), undefined);
});

test("a notice for a subscription of a purged account is taken and gives nothing", { skip: SKIP }, async () => {
  const user = await person();
  const it = sale(user.id);
  assert.equal(await verify(user, it), 200);
  await purge(user);
  await ok("DID_RENEW", renewal(it));
  assert.deepEqual(await records(it), []);
});

const namedSale = async () => {
  const user = await person();
  return { user, it: sale(user.id) };
};
type Named = Awaited<ReturnType<typeof namedSale>>;

test("a purchase notice beside the account's deletion: in every order the period is booked or recorded, never both", { skip: SKIP }, async (t) => {
  const wrong: Array<string> = [];
  for (const { at, statement, held, free, errors, made } of await everyOrder(db!.pg, namedSale,
    (of: Named, side: Side) => notify("SUBSCRIBED", of.it, undefined, {}, side),
    async (of: Named) => (await db!.call(of.user, "DELETE", "/me")).status)) {
    const [booked, recorded] = [(await credits(made.user)).length, (await records(made.it)).length];
    const line = `notice held before ${at} "${statement}": notice ${held}, deletion ${free}, ${booked} credit rows, ${recorded} records; ${errors.join(" | ")}`;
    t.diagnostic(line);
    if (held !== 200 || free !== 204 || booked + recorded !== 1) {wrong.push(line);}
  }
  assert.deepEqual(wrong, []);
});

// Everything the two notices leave: the ledger rows, the plan, the subscription and what was recorded for a person.
const left = async (made: Named) => ({
  credits: await credits(made.user),
  balance: Number((await rows("SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1", [made.user.id]))[0]?.balance_after ?? 0),
  plan: (await account(made.user))[0],
  subscription: (await stored(made.it))?.[3],
  records: (await records(made.it)).map((line) => line.split("reason=")[1]),
});

const booked = { credits: [PRO], balance: PRO, plan: "PRO", subscription: "ACTIVE", records: [] };
// A refund leaves the credits of a period already booked; a period refunded before its booking is never booked.
const refunded = { ...booked, plan: "FREE", subscription: "CANCELED" };
const neverBooked = { ...refunded, credits: [], balance: 0 };

const noticed = (made: Named, type: string) => (type === "REFUND" ? { ...made.it, revoked: Date.now() } : made.it);

for (const [name, first, second, states] of [
  ["a second notice", "SUBSCRIBED", "SUBSCRIBED", [booked]],
  ["its refund", "SUBSCRIBED", "REFUND", [refunded, neverBooked]],
  ["its purchase", "REFUND", "SUBSCRIBED", [refunded, neverBooked]],
] as const) {
  test(`a ${first} notice beside ${name}: every order ends as one of the two in turn`, { skip: SKIP }, async (t) => {
    for (const { at, statement, held, free, errors, made } of await everyOrder(db!.pg, namedSale,
      (made: Named, side: Side) => notify(first, noticed(made, first), undefined, {}, side),
      (made: Named, side: Side) => notify(second, noticed(made, second), undefined, {}, side))) {
      const state = await left(made);
      const line = `${first} held before ${at} "${statement}": held ${held}, ${second} ${free}, ${JSON.stringify(state)}; ${errors.join(" | ")}`;
      t.diagnostic(line);
      assert.deepEqual([held, free], [200, 200], line);
      assert.ok((states as ReadonlyArray<object>).some((allowed) => JSON.stringify(allowed) === JSON.stringify(state)), line);
    }
  });
}
