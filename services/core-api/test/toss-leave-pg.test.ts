// The last admin of a paying company deletes the account: nothing more is charged and the card key goes, here and at Toss.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SETTINGS: Partial<CoreEnv> = { PAYMENTS_ENABLED: "1", TOSS_SECRET_KEY: "test_sk", TOKEN_ENCRYPTION_KEY: "test-master", INTERNAL_JOB_TOKEN: "job-token" };
const DAY = 86_400_000;

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });
// The job works on every company, so each test starts without keys another one left.
beforeEach(async () => { await db?.pg.query("WITH old AS (DELETE FROM toss_old_keys) DELETE FROM toss_billing"); });

const seal = async (companyId: string, billingKey: string): Promise<string> => {
  const sealed = await encryptAes(await masterKey("test-master"), billingKey, companyId, "toss");
  return `${bytesToBase64(sealed.nonce)}:${bytesToBase64(sealed.ciphertext)}`;
};
const paying = async (periodEnd: Date) => {
  const { companyId = "", ...admin } = await db!.employer("Toss Co", `${crypto.randomUUID()}@toss.example`);
  await db!.pg.query(
    "INSERT INTO toss_billing (company_id, customer_key, billing_key_enc, plan, period_start, period_end, next_charge_at) VALUES ($1, $2, $3, 'PRO', now(), $4, $4)",
    [companyId, crypto.randomUUID(), await seal(companyId, "bk_plain"), periodEnd.toISOString()]);
  return { ...admin, companyId };
};
const bill = async (companyId: string) =>
  (await db!.pg.query("SELECT plan, billing_key_enc IS NOT NULL AS has_key, canceled_at IS NOT NULL AS canceled FROM toss_billing WHERE company_id = $1", [companyId])).rows[0];
const openAlerts = async (companyId: string) =>
  (await db!.pg.query("SELECT 1 FROM billing_alerts WHERE kind = 'TOSS_KEY_DELETE' AND reference_id = $1 AND resolved_at IS NULL", [companyId])).rowCount;

const cancel = (companyId: string) => db!.pg.query("UPDATE toss_billing SET canceled_at = now() WHERE company_id = $1", [companyId]);
const alertAge = async (companyId: string) =>
  (await db!.pg.query("SELECT detail, extract(day FROM now() - created_at)::int AS days FROM billing_alerts WHERE kind = 'TOSS_KEY_DELETE' AND reference_id = $1", [companyId])).rows[0];

const toss = (status: number) => {
  const calls: Array<string> = [];
  const fetch_: typeof fetch = async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return new Response(status === 200 ? "" : JSON.stringify({ code: status === 404 ? "NOT_FOUND_BILLING" : "FAILED_INTERNAL_SYSTEM_PROCESSING" }), { status });
  };
  return { calls, fetch: fetch_ };
};
const renewals = (fetch_: typeof fetch, now: Date) => handle(
  new Request("https://core.example/api/v1/internal/billing/toss-renew", { method: "POST", headers: { authorization: "Bearer job-token" } }),
  { APP_ENV: "production", ...SETTINGS }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => now, fetch: fetch_ });

test("the last admin's account deletion ends the subscription and deletes the card key at Toss", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await paying(new Date(Date.now() + 10 * DAY));
  const answer = toss(200);
  assert.equal((await db.call(admin, "DELETE", "/me", undefined, { fetch: answer.fetch }, { env: SETTINGS })).status, 204);
  assert.deepEqual(answer.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.deepEqual(await bill(admin.companyId), { plan: "PRO", has_key: false, canceled: true }, "the paid period stays for an admin who comes back");
  assert.equal(await openAlerts(admin.companyId), 0);
});

test("while Toss does not answer nothing is charged, the job tries again and an alert is open", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await paying(new Date(Date.now() - 1000));
  const down = toss(500);
  assert.equal((await db.call(admin, "DELETE", "/me", undefined, { fetch: down.fetch }, { env: SETTINGS })).status, 204, "the deletion does not wait for Toss");
  assert.deepEqual(await bill(admin.companyId), { plan: "PRO", has_key: true, canceled: true });

  assert.equal((await renewals(down.fetch, new Date())).status, 200);
  assert.equal(down.calls.some((call) => call.startsWith("POST")), false, "no charge after the admin left");
  assert.equal((await bill(admin.companyId))?.has_key, true);
  assert.equal(await openAlerts(admin.companyId), 1);

  const gone = toss(404);
  assert.equal((await renewals(gone.fetch, new Date())).status, 200);
  assert.deepEqual(gone.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.equal((await bill(admin.companyId))?.has_key, false);
  assert.equal(await openAlerts(admin.companyId), 0);
});

test("a normally cancelled plan ends with its period, and its card key goes with the same retry and alert", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { companyId } = await paying(new Date(Date.now() - 1000));
  await cancel(companyId);
  const down = toss(500);
  assert.equal((await renewals(down.fetch, new Date())).status, 200);
  assert.deepEqual(down.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.deepEqual(await bill(companyId), { plan: null, has_key: true, canceled: true }, "the key stays until Toss has deleted it");
  assert.equal(await openAlerts(companyId), 1);

  // The age counts from the first failure, not from the last one: the operator is told after a week.
  await db.pg.query("UPDATE billing_alerts SET created_at = now() - interval '8 days' WHERE reference_id = $1", [companyId]);
  assert.equal((await renewals(down.fetch, new Date())).status, 200);
  const { rows: [row] } = await db.pg.query("SELECT customer_key FROM toss_billing WHERE company_id = $1", [companyId]);
  const alert = await alertAge(companyId);
  assert.equal(alert?.days, 8);
  assert.ok(String(alert?.detail).includes(String(row?.customer_key)), "the alert names the customer to look up in the Toss console");

  const answer = toss(200);
  assert.equal((await renewals(answer.fetch, new Date())).status, 200);
  assert.deepEqual(answer.calls, ["DELETE /v1/billing/bk_plain"]);
  assert.equal((await bill(companyId))?.has_key, false);
  assert.equal(await openAlerts(companyId), 0);
});

for (const [name, leave] of [
  ["the last admin leaves", (admin: Awaited<ReturnType<typeof paying>>) => db!.call(admin, "DELETE", "/me", undefined, { fetch: toss(500).fetch }, { env: SETTINGS })],
  ["the plan is cancelled", (admin: Awaited<ReturnType<typeof paying>>) => cancel(admin.companyId)],
] as const) {
  test(`${name} after the job read its list and before the charge: nothing is charged`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const admin = await paying(new Date(Date.now() - 1000));
    const answer = toss(200);
    const { query } = db.pg;
    let left = false;
    const res = await handle(
      new Request("https://core.example/api/v1/internal/billing/toss-renew", { method: "POST", headers: { authorization: "Bearer job-token" } }),
      { APP_ENV: "production", ...SETTINGS },
      {
        query: async (sql, params) => {
          const result = await query(sql, params);
          if (!left && sql.includes("FROM toss_billing WHERE next_charge_at")) {
            left = true;
            assert.ok(result.rows.some((row) => row.company_id === admin.companyId), "the job has the company on its list");
            await leave(admin);
          }
          return result;
        },
        transaction: db.pg.transaction, fetch: answer.fetch,
      });
    assert.equal(res.status, 200);
    assert.equal(left, true);
    assert.equal(answer.calls.some((call) => call.startsWith("POST")), false);
    assert.equal((await db.pg.query("SELECT 1 FROM toss_orders WHERE company_id = $1", [admin.companyId])).rowCount, 0, "no order stays open for it");
  });
}

test("an account deletion waits for a charge that is already at Toss", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await paying(new Date(Date.now() - 1000));
  const order: Array<string> = [];
  let deletion: Promise<unknown> = Promise.resolve();
  await renewals(async (_input, init) => {
    if (init?.method !== "POST") {return new Response("");}
    order.push("charge sent");
    deletion = db!.call(admin, "DELETE", "/me", undefined, { fetch: toss(200).fetch }, { env: SETTINGS }).then(() => order.push("deletion done"));
    await new Promise((resolve) => {setTimeout(resolve, 300);});
    order.push("charge answered");
    return Response.json({ status: "DONE", paymentKey: "pk_" + crypto.randomUUID(), receipt: { url: "https://toss.example/r" } });
  }, new Date());
  await deletion;
  assert.deepEqual(order, ["charge sent", "charge answered", "deletion done"]);
  assert.deepEqual(await bill(admin.companyId), { plan: "PRO", has_key: false, canceled: true });
});

// From here on: replaced card keys, and keys of a first charge that did not go through. A key in use is never deleted.
/** A fake Toss. Registering a card with authKey X gives the key bk_X; `keys` gives another one. */
const fakeToss = () => {
  const state = { charge: "DONE", deletes: 200, keys: new Map<string, string>(), deleted: new Array<string>() };
  const fetch_: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/billing/authorizations/issue") {
      const { authKey }: { authKey: string } = JSON.parse(String(init?.body));
      return Response.json({ billingKey: state.keys.get(authKey) ?? "bk_" + authKey });
    }
    if (init?.method === "DELETE") {
      if (state.deletes === 200) {state.deleted.push(path.slice("/v1/billing/".length));}
      return state.deletes === 200 ? new Response("") : Response.json({ code: "FAILED_INTERNAL_SYSTEM_PROCESSING" }, { status: state.deletes });
    }
    if (path.startsWith("/v1/billing/")) {
      return state.charge === "DONE"
        ? Response.json({ status: "DONE", paymentKey: "pk_" + crypto.randomUUID(), receipt: { url: "https://toss.example/r" } })
        : Response.json({ code: state.charge }, { status: state.charge === "REJECT_CARD_PAYMENT" ? 403 : 500 });
    }
    return Response.json({ code: "NOT_FOUND_PAYMENT" }, { status: 404 });
  };
  return { state, fetch: fetch_ };
};
type Toss = ReturnType<typeof fakeToss>;

const company = async (): Promise<Person & { companyId: string }> => {
  const { companyId = "", ...admin } = await db!.employer("Toss Co", `${crypto.randomUUID()}@toss.example`);
  return { ...admin, companyId };
};
const post = (admin: Person, fake: Toss, path: string, body: unknown) => db!.call(admin, "POST", "/billing/toss/" + path, body, { fetch: fake.fetch }, { env: SETTINGS });
/** Registers a card and pays the first month with it, as the web does. */
const subscribe = async (admin: Person, fake: Toss, planId: string, authKey: string): Promise<number> => {
  const { data: { customerKey } } = await post(admin, fake, "billing-auth", { planId });
  return (await post(admin, fake, "billing-confirm", { authKey, customerKey, planId })).status;
};
const runJob = async (fake: Toss, now = new Date()): Promise<void> => {
  assert.equal((await renewals(fake.fetch, now)).status, 200);
};
const oldKeys = async (companyId: string) => (await db!.pg.query("SELECT 1 FROM toss_old_keys WHERE company_id = $1", [companyId])).rowCount;
const planOf = async (companyId: string) =>
  (await db!.pg.query("SELECT plan, billing_key_enc IS NOT NULL AS has_key FROM toss_billing WHERE company_id = $1", [companyId])).rows[0];
const openAlertRefs = async (companyId: string) =>
  (await db!.pg.query("SELECT reference_id FROM billing_alerts WHERE kind = 'TOSS_KEY_DELETE' AND company_id = $1 AND resolved_at IS NULL", [companyId])).rows.map((row) => row.reference_id);

test("a new card or plan replaces the key, and the job deletes only the old one at Toss", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  assert.equal(await subscribe(admin, fake, "BASIC", "one"), 200);
  assert.equal(await oldKeys(admin.companyId), 0);
  assert.equal(await subscribe(admin, fake, "PRO", "two"), 200);
  assert.equal(await oldKeys(admin.companyId), 1);
  assert.deepEqual(fake.state.deleted, []);

  await runJob(fake);
  assert.deepEqual(fake.state.deleted, ["bk_one"]);
  assert.equal(await oldKeys(admin.companyId), 0);
  assert.deepEqual(await planOf(admin.companyId), { plan: "PRO", has_key: true });
  await runJob(fake);
  assert.deepEqual(fake.state.deleted, ["bk_one"], "nothing is left for the next run");
});

test("the key of a declined first charge goes, and the running plan keeps its key", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  assert.equal(await subscribe(admin, fake, "BASIC", "good"), 200);
  fake.state.charge = "REJECT_CARD_PAYMENT";
  assert.equal(await subscribe(admin, fake, "PRO", "declined"), 402);
  await runJob(fake);
  assert.deepEqual(fake.state.deleted, ["bk_declined"]);
  assert.deepEqual(await planOf(admin.companyId), { plan: "BASIC", has_key: true });
});

test("a first charge in doubt keeps its key until the lookup ends the order", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  fake.state.charge = "FAILED_INTERNAL_SYSTEM_PROCESSING";
  assert.equal(await subscribe(admin, fake, "BASIC", "doubt"), 502);
  // Even a key that is already on the list stays while the open order may charge it.
  await db.pg.query("INSERT INTO toss_old_keys (billing_key_enc, company_id, created_at) VALUES ($1, $2, now())", [await seal(admin.companyId, "bk_doubt"), admin.companyId]);
  await runJob(fake);
  assert.deepEqual(fake.state.deleted, []);
  assert.deepEqual(await openAlertRefs(admin.companyId), []);

  // Toss does not know the order: it fails, and its key goes in the same run. The second row holds the same key.
  await runJob(fake, new Date(Date.now() + 11 * 60_000));
  assert.deepEqual([...new Set(fake.state.deleted)], ["bk_doubt"]);
  assert.equal(await oldKeys(admin.companyId), 0);
});

test("a payment settled after a newer plan leaves its key for deletion", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  assert.equal(await subscribe(admin, fake, "PRO", "newer"), 200);
  await db.pg.query(
    "INSERT INTO toss_orders (order_id, company_id, kind, plan, amount, status, payment_key, created_at, period_start, billing_key_enc) VALUES ($1, $2, 'PLAN', 'BASIC', 29000, 'PENDING', 'pk_late', now() - interval '1 hour', now() - interval '1 hour', $3)",
    [crypto.randomUUID(), admin.companyId, await seal(admin.companyId, "bk_late")]);
  await runJob(fake);
  assert.deepEqual(fake.state.deleted, ["bk_late"]);
  assert.deepEqual(await planOf(admin.companyId), { plan: "PRO", has_key: true });
});

test("a card registered again under the same key is not deleted", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  fake.state.keys.set("again", "bk_first");
  assert.equal(await subscribe(admin, fake, "BASIC", "first"), 200);
  assert.equal(await subscribe(admin, fake, "PRO", "again"), 200);
  await runJob(fake);
  assert.deepEqual(fake.state.deleted, []);
  assert.equal(await oldKeys(admin.companyId), 0);
  assert.deepEqual(await planOf(admin.companyId), { plan: "PRO", has_key: true });
});

test("while Toss does not answer the key stays and one alert is open, then both go", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  await subscribe(admin, fake, "BASIC", "a");
  await subscribe(admin, fake, "PRO", "b");
  await subscribe(admin, fake, "ULTRA", "c");
  fake.state.deletes = 500;
  await runJob(fake);
  await runJob(fake);
  assert.equal(await oldKeys(admin.companyId), 2);
  assert.deepEqual(await openAlertRefs(admin.companyId), ["old:" + admin.companyId]);

  fake.state.deletes = 200;
  await runJob(fake);
  assert.deepEqual(new Set(fake.state.deleted), new Set(["bk_a", "bk_b"]));
  assert.equal(await oldKeys(admin.companyId), 0);
  assert.deepEqual(await openAlertRefs(admin.companyId), []);
});

test("the last admin's account deletion takes the old keys along", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const admin = await company();
  const fake = fakeToss();
  await subscribe(admin, fake, "BASIC", "x");
  await subscribe(admin, fake, "PRO", "y");
  assert.equal((await db.call(admin, "DELETE", "/me", undefined, { fetch: fake.fetch }, { env: SETTINGS })).status, 204);
  assert.deepEqual(new Set(fake.state.deleted), new Set(["bk_x", "bk_y"]));
  assert.equal(await oldKeys(admin.companyId), 0);
  assert.deepEqual(await planOf(admin.companyId), { plan: "PRO", has_key: false });
});
