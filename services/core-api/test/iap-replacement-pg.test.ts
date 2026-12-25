import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";

import { reserveCredits } from "../src/jobs/credits.ts";
import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { patient, whileHeld } from "../test-support/held.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NOW = Date.parse("2026-11-02T09:00:00.000Z");
const PRO = 27_000_000;
const ULTRA = 108_000_000;

const env: CoreEnv = { APP_ENV: "production", PAYMENTS_ENABLED: "1", IAP_PRODUCT_PRO: "play.pro", IAP_PRODUCT_ULTRA: "play.ultra" };

type Shop = Record<string, Purchase>;

const shop = (entries: Shop): Shop => entries;

type Purchase = {
  productId: "play.pro" | "play.ultra"; linked?: string; expiresAt?: string; deferred?: "play.pro" | "play.ultra"; asks?: "play.pro" | "play.ultra";
  grace?: boolean; sandbox?: boolean; hang?: boolean;
};

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const authed = (userId: string, companyId?: string): Query => async (sql, params = []) => {
  if (sql.includes("rate_limits") && !String(params[0]).startsWith("store-refresh:")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: "idem" }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.includes("access_tokens")) {
    const user = (await pg!.query("SELECT plan, subscription_status, stripe_customer_id, period_ends_at FROM users WHERE id = $1", [userId])).rows[0];
    return { rows: [{
      id: userId, display_name: "fixture", locale: "ko", plan: user.plan ?? "FREE", subscription_status: user.subscription_status ?? "NONE",
      stripe_customer_id: user.stripe_customer_id, period_ends_at: user.period_ends_at, created_at: new Date(NOW).toISOString(),
      token_expires_at: "2099-01-01T00:00:00Z", is_employer: companyId !== undefined, company_id: companyId ?? null, company_role: companyId ? "ADMIN" : null,
    }], rowCount: 1 };
  }
  return pg!.query(sql, params);
};

const playWorld = async (t: TestContext, purchases: Record<string, Purchase>, shared?: string) => {
  if (!pg) {
    t.skip("set BILLING_PG_URL to a migrated Postgres");
    return null;
  }
  const userId = crypto.randomUUID();
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'google', $2, 'fixture')", [userId, userId]);
  const tag = shared ?? userId.slice(0, 8);
  const hops: Array<string> = [];
  const checks: Array<string> = [];
  const worldEnv: CoreEnv = { ...env, STORE_SANDBOX_USER_IDS: userId };
  const tokenOf = (name: string): string => `${name}-${tag}`;
  let note = { type: "", token: "", productId: "" };
  let clock = NOW;
  const deps: Deps = {
    query: authed(userId), now: () => new Date(clock),
    transaction: (work) => patient(pg!)(work),
    stores: {
      verifyApple: async () => { throw new Error("apple"); },
      verifyGoogle: async (purchaseToken) => {
        const name = Object.keys(purchases).find((key) => tokenOf(key) === purchaseToken) ?? "";
        const purchase = purchases[name];
        checks.push(name);
        if (purchase.hang) {return new Promise(() => {});}
        return {
          grace: purchase.grace, sandbox: purchase.sandbox,
          productId: purchase.productId, originalTransactionId: purchaseToken, expiresAt: purchase.expiresAt ?? "2026-12-02T09:00:00.000Z", consumable: false,
          linkedPurchaseToken: purchase.linked ? tokenOf(purchase.linked) : undefined, deferredProductId: purchase.deferred,
        };
      },
      googleLinkedToken: async (purchaseToken) => {
        const name = Object.keys(purchases).find((key) => tokenOf(key) === purchaseToken) ?? "";
        hops.push(name);
        const linked = purchases[name]?.linked;
        return linked ? tokenOf(linked) : undefined;
      },
      decodeAppleNotification: async () => { throw new Error("apple"); },
      decodeGoogleNotification: async () => ({ notificationType: note.type, purchaseToken: note.token, productId: note.productId, expiresAt: null }),
    },
  };
  const verify = async (name: string): Promise<number> => {
    resetLimits();
    const res = await handle(new Request("https://core.example/api/v1/billing/iap/verify", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ platform: "GOOGLE_PLAY", productId: purchases[name].asks ?? purchases[name].productId, purchaseToken: tokenOf(name) }),
    }), worldEnv, deps);
    return res.status;
  };
  const notify = async (type: string, name: string): Promise<number> => {
    resetLimits();
    note = { type, token: tokenOf(name), productId: purchases[name].asks ?? purchases[name].productId };
    const res = await handle(new Request("https://core.example/api/v1/billing/webhook/google-play", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: { data: btoa(JSON.stringify({ subscriptionNotification: {} })) } }),
    }), worldEnv, deps);
    return res.status;
  };
  const ledger = async () => (await pg!.query("SELECT reference_id, amount_micro_credits FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [userId])).rows
    .map((row) => [String(row.reference_id).replace(`-${tag}`, "").replace(/:\d+$/, ""), Number(row.amount_micro_credits)]);
  const statuses = async () => Object.fromEntries((await pg!.query("SELECT original_transaction_id, status FROM iap_subscriptions WHERE user_id = $1", [userId])).rows
    .map((row) => [String(row.original_transaction_id).replace(`-${tag}`, ""), row.status]));
  const plan = async () => (await pg!.query("SELECT plan, subscription_status FROM users WHERE id = $1", [userId])).rows[0];
  const read = async (): Promise<number> => {
    resetLimits();
    return (await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer t" } }), worldEnv, deps)).status;
  };
  const refillAt = async (): Promise<string | undefined> => {
    resetLimits();
    const res = await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer t" } }), worldEnv, deps);
    const body: { data: { creditsRefillAt?: string } } = await res.json();
    return body.data.creditsRefillAt;
  };
  const at = (iso: string) => { clock = Date.parse(iso); };
  /** The day GET /billing names and the day the 402 names, at the same moment. */
  const days = async (): Promise<[string | undefined, string | undefined]> => [await refillAt(), await refusalDay(userId, clock)];
  return { days, userId, tag, hops, checks, verify, notify, ledger, statuses, plan, read, refillAt, at };
};

const chainOf = (length: number) => {
  const names = ["a", ...Array.from({ length }, (_, index) => "l" + index), "z"];
  return Object.fromEntries(names.map((name, index): [string, Purchase] => [name, { productId: name === "z" ? "play.ultra" : "play.pro", linked: names[index - 1] }]));
};

test("a Play upgrade retires the replaced token and grants nothing by token, also on re-verify", async (t) => {
  const world = await playWorld(t, { a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a" } });
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.verify("b"), 200);
  assert.equal(await world.verify("b"), 200);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", b: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:b", 0]]);
  assert.deepEqual(await world.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
  assert.deepEqual(world.hops, []);
});

test("a Play downgrade and a switch back up grant nothing by token", async (t) => {
  const world = await playWorld(t, {
    a: { productId: "play.ultra" }, b: { productId: "play.pro", linked: "a" }, c: { productId: "play.ultra", linked: "b" },
  });
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.verify("b"), 200);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
  assert.equal(await world.verify("c"), 200);
  assert.equal(await world.verify("c"), 200);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", b: "REPLACED", c: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", ULTRA], ["period:b", 0], ["period:c", 0]]);
  assert.deepEqual(await world.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
});

test("a Play replacement linked to another account's purchase is refused and writes nothing", async (t) => {
  const purchases = {
    a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a" }, c: { productId: "play.ultra" }, d: { productId: "play.ultra", linked: "c" },
    e: { productId: "play.ultra", linked: "d" },
  } satisfies Record<string, Purchase>;
  const owner = await playWorld(t, purchases);
  if (!owner) {return;}
  const other = await playWorld(t, purchases, owner.tag);
  if (!other) {return;}
  assert.equal(await owner.verify("a"), 200);
  assert.equal(await owner.verify("c"), 200);
  assert.equal(await other.verify("b"), 409);
  assert.equal(await other.verify("e"), 409);
  assert.deepEqual(other.hops, ["d"]);
  assert.deepEqual(await other.statuses(), {});
  assert.deepEqual(await other.ledger(), []);
  assert.deepEqual(await other.plan(), { plan: "FREE", subscription_status: "NONE" });
  assert.deepEqual(await owner.statuses(), { a: "ACTIVE", c: "ACTIVE" });
});

test("a Play replacement after a skipped verify follows the chain to the stale row", async (t) => {
  const world = await playWorld(t, {
    a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a" }, c: { productId: "play.pro", linked: "b" },
  });
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.verify("c"), 200);
  assert.deepEqual(world.hops, ["b"]);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", c: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:c", 0]]);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
});

test("the Play chain walk stops after five hops and still grants nothing", async (t) => {
  const near = await playWorld(t, chainOf(5));
  if (!near) {return;}
  assert.equal(await near.verify("a"), 200);
  assert.equal(await near.verify("z"), 200);
  assert.equal(near.hops.length, 5);
  assert.deepEqual(await near.statuses(), { a: "REPLACED", z: "ACTIVE" });
  assert.deepEqual(await near.ledger(), [["period:a", PRO], ["period:z", 0]]);
  const far = await playWorld(t, chainOf(6));
  if (!far) {return;}
  assert.equal(await far.verify("a"), 200);
  assert.equal(await far.verify("z"), 200);
  assert.equal(far.hops.length, 5);
  assert.deepEqual(await far.statuses(), { a: "ACTIVE", z: "ACTIVE" });
  assert.deepEqual(await far.ledger(), [["period:a", PRO], ["period:z", 0]]);
});

test("notices for a replaced Play token leave the plan, the row and the credits alone", async (t) => {
  const world = await playWorld(t, { a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a" } });
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.verify("b"), 200);
  assert.equal(await world.notify("EXPIRED", "a"), 200);
  assert.equal(await world.notify("RENEWAL", "a"), 200);
  assert.equal(await world.verify("a"), 400);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", b: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:b", 0]]);
  assert.deepEqual(await world.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
  assert.equal(await world.notify("EXPIRED", "b"), 200);
  assert.deepEqual(await world.plan(), { plan: "FREE", subscription_status: "CANCELED" });
});

test("a renewal notice that runs with the upgrade leaves the replaced token retired", async (t) => {
  const world = await playWorld(t, { a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a" } });
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  // The upgrade waits for the account first; the notice has read the old row by the time it waits.
  const answers = await whileHeld(pg!, (q) => q("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [world.userId]),
    [() => world.verify("b"), () => world.notify("RENEWAL", "a")]);
  assert.deepEqual(answers, [200, 200]);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", b: "ACTIVE" });
  assert.deepEqual(await world.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
});

test("a store subscriber gets plan credits per paid period, not per calendar month, so an upgrade before the 1st and a deferred downgrade grant nothing extra", async (t) => {
  const purchases = shop({
    a: { productId: "play.pro" },
    b: { productId: "play.ultra", linked: "a" },
    c: { productId: "play.ultra", deferred: "play.pro", asks: "play.pro", linked: "b", expiresAt: "2027-01-02T09:00:00.000Z" },
  });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-11-28T09:00:00.000Z");
  assert.equal(await world.verify("b"), 200);
  world.at("2026-12-01T09:00:00.000Z");
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:b", 0]]);
  world.at("2026-12-02T09:00:00.000Z");
  purchases.b.expiresAt = "2027-01-02T09:00:00.000Z";
  assert.equal(await world.notify("RENEWAL", "b"), 200);
  assert.equal(await world.notify("RENEWAL", "b"), 200);
  world.at("2026-12-20T09:00:00.000Z");
  assert.equal(await world.verify("c"), 200);
  assert.equal(await world.notify("PURCHASE", "c"), 200);
  assert.deepEqual(await world.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
  world.at("2027-01-01T09:00:00.000Z");
  assert.equal(await world.read(), 200);
  world.at("2027-01-02T09:00:00.000Z");
  purchases.c = { productId: "play.pro", asks: "play.pro", linked: "b", expiresAt: "2027-02-02T09:00:00.000Z" };
  assert.equal(await world.notify("RENEWAL", "c"), 200);
  assert.deepEqual(await world.statuses(), { a: "REPLACED", b: "REPLACED", c: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:b", 0], ["period:b", ULTRA], ["period:c", 0], ["period:c", PRO]]);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
});

test("a store row past its expiry plus grace stops driving the plan and its grants, and a recovery brings both back", async (t) => {
  const purchases = shop({ a: { productId: "play.pro" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-12-10T09:00:00.000Z");
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO]]);
  world.at("2026-12-19T09:00:00.000Z");
  assert.equal(await world.read(), 200);
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.plan(), { plan: "FREE", subscription_status: "CANCELED" });
  assert.deepEqual(await world.statuses(), { a: "CANCELED" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["monthly:2026-12", 1_800_000]]);
  purchases.a.expiresAt = "2027-01-19T09:00:00.000Z";
  assert.equal(await world.notify("PURCHASE", "a"), 200);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["monthly:2026-12", 1_800_000], ["period:a", PRO]]);
});

test("two live store rows with the same expiry: the newer one drives the plan", async (t) => {
  const world = await playWorld(t, chainOf(6));
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.verify("z"), 200);
  assert.deepEqual(await world.statuses(), { a: "ACTIVE", z: "ACTIVE" });
  assert.equal(await world.notify("EXPIRED", "z"), 200);
  assert.deepEqual(await world.plan(), { plan: "FREE", subscription_status: "CANCELED" });
});

test("a Play resubscribe linked to a lapsed or canceled row is a fresh purchase", async (t) => {
  const canceled = await playWorld(t, { a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a", expiresAt: "2027-01-20T09:00:00.000Z" } });
  if (!canceled) {return;}
  assert.equal(await canceled.verify("a"), 200);
  canceled.at("2026-12-20T09:00:00.000Z");
  assert.equal(await canceled.notify("EXPIRED", "a"), 200);
  assert.equal(await canceled.verify("b"), 200);
  assert.equal(await canceled.verify("b"), 200);
  assert.deepEqual(await canceled.ledger(), [["period:a", PRO], ["period:b", ULTRA]]);
  assert.deepEqual(await canceled.plan(), { plan: "ULTRA", subscription_status: "ACTIVE" });
  const lapsed = await playWorld(t, { a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a", expiresAt: "2027-01-03T09:00:00.000Z" } });
  if (!lapsed) {return;}
  assert.equal(await lapsed.verify("a"), 200);
  lapsed.at("2026-12-03T09:00:00.000Z");
  assert.equal(await lapsed.verify("b"), 200);
  assert.deepEqual(await lapsed.statuses(), { a: "REPLACED", b: "ACTIVE" });
  assert.deepEqual(await lapsed.ledger(), [["period:a", PRO], ["period:b", ULTRA]]);
});

const legacyStore = async (world: NonNullable<Awaited<ReturnType<typeof playWorld>>>, grants: Array<[string, number, string]>) => {
  await pg!.query("UPDATE users SET plan = 'PRO', subscription_status = 'ACTIVE' WHERE id = $1", [world.userId]);
  await pg!.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, expires_at, status) VALUES ($1, $2, 'GOOGLE_PLAY', $3, 'play.pro', '2026-12-10T09:00:00Z', 'ACTIVE')",
    [crypto.randomUUID(), world.userId, `a-${world.tag}`]);
  let balance = 0;
  for (const [ref, amount, at] of grants) {
    balance += amount;
    await pg!.query("INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES ($1, $2, 'PURCHASE', $3, $4, $5, $6)",
      [crypto.randomUUID(), world.userId, amount, balance, ref === "a" ? `a-${world.tag}` : ref, at]);
  }
};

test("deploy month: a store subscriber's current period is paid once, by the old calendar row or the new period row", async (t) => {
  const purchases = shop({ a: { productId: "play.pro", expiresAt: "2026-12-10T09:00:00.000Z" } });
  const covered = await playWorld(t, purchases);
  if (!covered) {return;}
  await legacyStore(covered, [["a", PRO, "2026-10-10T09:00:00Z"], ["monthly:2026-11", PRO, "2026-11-03T09:00:00Z"]]);
  covered.at("2026-11-28T09:00:00.000Z");
  assert.equal(await covered.read(), 200);
  assert.equal(await covered.verify("a"), 200);
  covered.at("2026-12-01T09:00:00.000Z");
  assert.equal(await covered.read(), 200);
  assert.deepEqual(await covered.ledger(), [["a", PRO], ["monthly:2026-11", PRO]]);
  covered.at("2026-12-10T09:00:00.000Z");
  purchases.a.expiresAt = "2027-01-10T09:00:00.000Z";
  assert.equal(await covered.notify("RENEWAL", "a"), 200);
  assert.deepEqual(await covered.ledger(), [["a", PRO], ["monthly:2026-11", PRO], ["period:a", PRO]]);
  const unread = await playWorld(t, { a: { productId: "play.pro", expiresAt: "2026-12-10T09:00:00.000Z" } });
  if (!unread) {return;}
  await legacyStore(unread, [["a", PRO, "2026-10-10T09:00:00Z"], ["monthly:2026-10", PRO, "2026-10-12T09:00:00Z"]]);
  unread.at("2026-11-28T09:00:00.000Z");
  assert.equal(await unread.read(), 200);
  assert.equal(await unread.read(), 200);
  assert.deepEqual(await unread.ledger(), [["a", PRO], ["monthly:2026-10", PRO], ["period:a", PRO]]);
  const bought = await playWorld(t, { a: { productId: "play.pro", expiresAt: "2026-12-10T09:00:00.000Z" } });
  if (!bought) {return;}
  await legacyStore(bought, [["a", PRO, "2026-11-10T09:00:00Z"], ["monthly:2026-11", PRO, "2026-11-10T09:01:00Z"]]);
  bought.at("2026-11-28T09:00:00.000Z");
  assert.equal(await bought.verify("a"), 200);
  assert.equal(await bought.read(), 200);
  assert.deepEqual(await bought.ledger(), [["a", PRO], ["monthly:2026-11", PRO]]);
});

test("a Play grace period moves the expiry without a payment, so it grants nothing until a paid recovery", async (t) => {
  const purchases = shop({ a: { productId: "play.pro" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-12-03T09:00:00.000Z");
  purchases.a = { productId: "play.pro", expiresAt: "2026-12-09T09:00:00.000Z", grace: true };
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.notify("PURCHASE", "a"), 200);
  purchases.a.expiresAt = "2026-12-10T09:00:00.000Z";
  assert.equal(await world.notify("RENEWAL", "a"), 200);
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["grace:a", 0], ["grace:a", 0]]);
  purchases.a = { productId: "play.pro", expiresAt: "2027-01-02T09:00:00.000Z" };
  assert.equal(await world.notify("PURCHASE", "a"), 200);
  assert.equal(await world.verify("a"), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["grace:a", 0], ["grace:a", 0], ["period:a", PRO]]);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
});

test("a Play recovery whose paid expiry equals the grace expiry pays that period once", async (t) => {
  const purchases = shop({ a: { productId: "play.pro" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-12-03T09:00:00.000Z");
  purchases.a = { productId: "play.pro", expiresAt: "2027-01-02T09:00:00.000Z", grace: true };
  assert.equal(await world.notify("RENEWAL", "a"), 200);
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["grace:a", 0]]);
  purchases.a.grace = false;
  assert.equal(await world.notify("RENEWAL", "a"), 200);
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.notify("RENEWAL", "a"), 200);
  assert.equal(await world.read(), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["grace:a", 0], ["period:a", PRO]]);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
});

const stripePaying = async (world: NonNullable<Awaited<ReturnType<typeof playWorld>>>, customer: string | null) => {
  await pg!.query("UPDATE users SET plan = 'PRO', subscription_status = 'ACTIVE', stripe_customer_id = $2, period_ends_at = '2026-11-20T00:00:00Z' WHERE id = $1", [world.userId, customer]);
  await pg!.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, expires_at, status) VALUES ($1, $2, 'GOOGLE_PLAY', $3, 'play.pro', '2026-10-01T09:00:00Z', 'ACTIVE')",
    [crypto.randomUUID(), world.userId, `a-${world.tag}`]);
};

test("retiring a dead store row keeps the plan and the month's credits of a user paying by Stripe", async (t) => {
  const paying = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!paying) {return;}
  await stripePaying(paying, `cus_${paying.tag}`);
  assert.equal(await paying.read(), 200);
  assert.equal(await paying.read(), 200);
  assert.deepEqual(await paying.statuses(), { a: "CANCELED" });
  assert.deepEqual(await paying.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
  assert.deepEqual(await paying.ledger(), [["monthly:2026-11", PRO]]);
  const storeOnly = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!storeOnly) {return;}
  await stripePaying(storeOnly, null);
  assert.equal(await storeOnly.read(), 200);
  assert.deepEqual(await storeOnly.plan(), { plan: "FREE", subscription_status: "CANCELED" });
  assert.deepEqual(await storeOnly.ledger(), [["monthly:2026-11", 1_800_000]]);
});

test("a late EXPIRED for a dead store row leaves the plan of a user paying by Stripe", async (t) => {
  const paying = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!paying) {return;}
  await stripePaying(paying, `cus_${paying.tag}`);
  assert.equal(await paying.notify("EXPIRED", "a"), 200);
  assert.deepEqual(await paying.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
  const storeOnly = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!storeOnly) {return;}
  await stripePaying(storeOnly, null);
  assert.equal(await storeOnly.notify("EXPIRED", "a"), 200);
  assert.deepEqual(await storeOnly.plan(), { plan: "FREE", subscription_status: "CANCELED" });
});

test("a read after a lost Play renewal notice refreshes the lapsed row once per window and grants the renewed period", async (t) => {
  const purchases = shop({ a: { productId: "play.pro" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.equal(await world.refillAt(), "2026-12-02T09:00:00.000Z");
  world.at("2026-12-05T07:00:00.000Z");
  assert.equal(await world.read(), 200);
  assert.equal(await world.read(), 200);
  assert.deepEqual(world.checks, ["a", "a"]);
  assert.deepEqual(await world.ledger(), [["period:a", PRO]]);
  world.at("2026-12-05T13:00:00.000Z");
  purchases.a.expiresAt = "2027-01-02T09:00:00.000Z";
  assert.equal(await world.refillAt(), "2027-01-02T09:00:00.000Z");
  assert.equal(await world.read(), 200);
  assert.deepEqual(world.checks, ["a", "a", "a"]);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:a", PRO]]);
  assert.deepEqual(await world.plan(), { plan: "PRO", subscription_status: "ACTIVE" });
});

test("a hung Play refresh does not hold the read", async (t) => {
  const purchases = shop({ a: { productId: "play.pro" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-12-05T09:00:00.000Z");
  purchases.a.hang = true;
  const started = Date.now();
  assert.equal(await world.refillAt(), undefined);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(await world.ledger(), [["period:a", PRO]]);
});

test("an allowlisted sandbox token pays its first period only, not each accelerated renewal", async (t) => {
  const purchases = shop({ a: { productId: "play.pro", sandbox: true, expiresAt: "2026-11-02T09:05:00.000Z" } });
  const world = await playWorld(t, purchases);
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  for (const [now, end] of [["09:06", "09:10"], ["09:11", "09:15"]]) {
    world.at(`2026-11-02T${now}:00.000Z`);
    purchases.a.expiresAt = `2026-11-02T${end}:00.000Z`;
    assert.equal(await world.notify("RENEWAL", "a"), 200);
  }
  assert.equal(await world.verify("a"), 200);
  assert.deepEqual(await world.ledger(), [["period:a", PRO], ["period:a", 0], ["period:a", 0]]);
});

/** `details.resetAt` of the 402 a send gets when nothing is left; undefined when the key is missing. */
const refusalDay = async (userId: string, clock: number, companyId?: string): Promise<string | undefined> => {
  try {
    await pg!.transaction!((q) => reserveCredits(q, { userId, companyId, amount: 10n ** 15n, now: new Date(clock) }));
  } catch (error) {
    assert.ok(error instanceof HttpError && error.code === "INSUFFICIENT_CREDITS", String(error));
    const details = JSON.stringify(error.details);
    const read: { resetAt?: string } = JSON.parse(details);
    return read.resetAt;
  }
  return assert.fail("not refused");
};

const both = (day: string | undefined): [string | undefined, string | undefined] => [day, day];
const DECEMBER = "2026-12-01T00:00:00.000Z";
const PERIOD_END = "2026-12-02T09:00:00.000Z";

test("the refusal names the day billing names: free, and a plan without a store purchase, get the 1st of next month", async (t) => {
  const world = await playWorld(t, shop({}));
  if (!world) {return;}
  assert.deepEqual(await world.days(), both(DECEMBER));
  await pg!.query("UPDATE users SET plan = 'PRO' WHERE id = $1", [world.userId]);
  assert.deepEqual(await world.days(), both(DECEMBER));
});

test("the refusal names the end of a store period, also after auto-renew is off, and the 1st once it has ended", async (t) => {
  const world = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.deepEqual(await world.days(), both(PERIOD_END));
  assert.equal(await world.notify("CANCELED", "a"), 200);
  assert.deepEqual(await world.days(), both(PERIOD_END));
  world.at("2026-12-03T09:00:00.000Z");
  assert.equal(await world.notify("EXPIRED", "a"), 200);
  assert.deepEqual(await world.plan(), { plan: "FREE", subscription_status: "CANCELED" });
  assert.deepEqual(await world.days(), both("2027-01-01T00:00:00.000Z"));
});

test("the refusal names no day while a renewal is still out", async (t) => {
  const world = await playWorld(t, shop({ a: { productId: "play.pro" } }));
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-12-10T09:00:00.000Z");
  assert.deepEqual(await world.days(), both(undefined));
});

test("after a plan change the refusal names the end of the period that is live now", async (t) => {
  const world = await playWorld(t, shop({ a: { productId: "play.pro" }, b: { productId: "play.ultra", linked: "a", expiresAt: "2026-12-12T09:00:00.000Z" } }));
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  world.at("2026-11-12T09:00:00.000Z");
  assert.equal(await world.verify("b"), 200);
  assert.deepEqual(await world.days(), both("2026-12-12T09:00:00.000Z"));
});

test("the refusal names the end of a period a year long", async (t) => {
  const world = await playWorld(t, shop({ a: { productId: "play.pro", expiresAt: "2027-11-02T09:00:00.000Z" } }));
  if (!world) {return;}
  assert.equal(await world.verify("a"), 200);
  assert.deepEqual(await world.days(), both("2027-11-02T09:00:00.000Z"));
});

test("a company on a Stripe period is named no day, one without it the 1st of next month", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const [userId, companyId] = [crypto.randomUUID(), crypto.randomUUID()];
  await pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer) VALUES ($1, 'google', $2, 'fixture', true)", [userId, userId]);
  await pg.query("INSERT INTO companies (id, name, plan) VALUES ($1, 'fixture', 'PRO')", [companyId]);
  await pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')", [companyId, userId]);
  const days = async (): Promise<[string | undefined, string | undefined]> => {
    resetLimits();
    const res = await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer t" } }), env,
      { query: authed(userId, companyId), transaction: (work) => pg!.transaction!(work), now: () => new Date(NOW) });
    const body: { data: { creditsRefillAt?: string } } = await res.json();
    return [body.data.creditsRefillAt, await refusalDay(userId, NOW, companyId)];
  };
  assert.deepEqual(await days(), both(DECEMBER));
  await pg.query("UPDATE companies SET credit_period_start = $2 WHERE id = $1", [companyId, new Date(NOW).toISOString()]);
  assert.deepEqual(await days(), both(undefined));
});
