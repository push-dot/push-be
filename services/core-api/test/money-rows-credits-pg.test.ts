// Plan credits, top-ups, balances and browser time stay with their owner, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botTopups, ensureMonthlyGrant, grantPeriod, grantStorePeriod, keyLevel, monthGranted, monthKey, periodKey } from "../src/billing/credits.ts";
import { availableMicro } from "../src/jobs/credits.ts";
import { companyLedger } from "../src/routes/billing.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import { routeCtx } from "../test-support/route-ctx.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const SECRET = "[REDACTED-SECRET-78f2c4ff]";
const PACK = 9_000_000;
const BOT_PACK = "push.bot.credits.topup";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows.map((row) => ({ ...row }));
const query = (text: string, params?: Array<unknown>) => db!.pg.query(text, params);

const company = async (): Promise<string> => {
  const id = randomUUID();
  await sql("INSERT INTO companies (id, name) VALUES ($1::uuid, $1::text)", [id]);
  return id;
};
const companyRows = (id: string) => sql(
  "SELECT reference_id, amount_micro_credits::int AS amount, balance_after::int AS balance FROM billing_ledger WHERE company_id = $1 ORDER BY seq", [id]);
const userRows = (user: Person) => sql(
  "SELECT type, reference_id, amount_micro_credits::int AS amount FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id]);
const bought = async (user: Person, amount: number, reference: string, type = "PURCHASE"): Promise<void> => {
  await sql(
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, $4, $2, $2, $3, now())",
    [user.id, amount, reference, type]);
};
const companyBought = async (companyId: string, amount: number, reference: string): Promise<void> => {
  await sql(
    "INSERT INTO billing_ledger (id, company_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', $2, $2, $3, now())",
    [companyId, amount, reference]);
};
const used = async (user: Person, cost: number, status = "SETTLED", id = randomUUID()): Promise<void> => {
  await sql(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source) VALUES ($1, $2, 'OPENROUTER', 'm', true, 0, 0, $3, $4, now(), 'chat')",
    [id, user.id, cost, status]);
};

test("a person with no phone who is made on the 31st gets the next month", skip, async () => {
  const grant = (user: Person, now: Date) => db!.pg.transaction!((q) => ensureMonthlyGrant(q, { audience: "PERSONAL", plan: "FREE", ownerId: user.id, now }));
  const born = await db!.person("FREE");
  const jan31 = new Date("2027-01-31T06:00:00Z");
  await sql("UPDATE users SET phone = NULL, created_at = $2 WHERE id = $1", [born.id, "2027-01-31T05:00:00Z"]);
  await grant(born, jan31);
  assert.deepEqual((await userRows(born)).map((row) => row.reference_id), ["monthly:2027-02"]);
  assert.equal(await monthGranted(query, { audience: "PERSONAL", plan: "FREE", ownerId: born.id, now: jan31 }), true);
  await grant(born, new Date("2027-02-01T00:00:00Z"));
  assert.deepEqual((await userRows(born)).map((row) => row.reference_id), ["monthly:2027-02"]);
  await sql("UPDATE users SET phone = '+' || translate($1::uuid::text, '-abcdef', '') WHERE id = $1", [born.id]);
  await grant(born, jan31);
  assert.deepEqual((await userRows(born)).map((row) => row.reference_id), ["monthly:2027-02", "monthly:2027-01"]);

  const earlier = await db!.person("FREE");
  await sql("UPDATE users SET phone = NULL, created_at = $2 WHERE id = $1", [earlier.id, "2027-01-30T05:00:00Z"]);
  await grant(earlier, jan31);
  assert.deepEqual((await userRows(earlier)).map((row) => row.reference_id), ["monthly:2027-01"]);

  const december = await db!.person("FREE");
  await sql("UPDATE users SET phone = NULL, created_at = $2 WHERE id = $1", [december.id, "2026-12-31T05:00:00Z"]);
  await grant(december, new Date("2026-12-31T12:00:00Z"));
  assert.deepEqual((await userRows(december)).map((row) => row.reference_id), ["monthly:2027-01"]);
});

test("a company's month grant and period level count its own rows only", skip, async () => {
  const [rich, other] = [await company(), await company()];
  const now = new Date();
  const month = monthKey(now);
  const ask = (ownerId: string, plan = "PRO") => monthGranted(query, { audience: "EMPLOYER", plan, ownerId, now });
  assert.equal(await ask(other), false);
  // A legacy row of the whole month covers its own company, and no other.
  await companyBought(rich, 180_000_000, month);
  const before_ = await companyRows(rich);
  assert.equal(await ask(rich), true);
  assert.equal(await ask(other), false);
  assert.equal(await ask(other, "FREE"), true);
  await db!.pg.transaction!((q) => ensureMonthlyGrant(q, { audience: "EMPLOYER", plan: "PRO", ownerId: other, now }));
  assert.deepEqual((await companyRows(other)).map((row) => [row.reference_id, row.amount]), [[`${month}:BASIC`, 18_000_000], [`${month}:PRO`, 72_000_000]]);
  const key = periodKey("sub", now);
  await db!.pg.transaction!((q) => grantPeriod(q, { companyId: rich, subscriptionId: "sub", periodStart: now, plan: "ULTRA", carry: 0, now }));
  assert.equal(await keyLevel(query, rich, key), 180_000_000);
  assert.equal(await keyLevel(query, other, key), 0);
  assert.deepEqual((await companyRows(rich)).slice(0, before_.length), before_);
});

test("a sandbox period of a token another account was granted still counts for this one", skip, async () => {
  const [first, second] = [await db!.person("PRO"), await db!.person("PRO")];
  const token = randomUUID();
  const now = new Date();
  const grant = (user: Person, fresh: boolean, days: number) => db!.pg.transaction!((q) => grantStorePeriod(q, {
    userId: user.id, token, expiresAt: new Date(now.getTime() + days * 86_400_000).toISOString(), amount: 27_000_000, now, fresh, sandbox: true }));
  await grant(first, true, 20);
  const before_ = await userRows(first);
  await grant(second, false, 50);
  assert.deepEqual((await userRows(second)).map((row) => row.amount), [27_000_000]);
  assert.deepEqual(await userRows(first), before_);
});

test("the top-ups left of a person are their own purchases, refunds and code runs", skip, async () => {
  const [mine, other] = [await db!.person("PRO"), await db!.person("PRO")];
  const pack = async (user: Person): Promise<string> => {
    const reference = randomUUID();
    await sql(
      "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES (gen_random_uuid(), $1, 'APP_STORE', $2, $3, 'CONSUMED')",
      [user.id, reference, BOT_PACK]);
    await bought(user, PACK, reference);
    return reference;
  };
  const [open, refunded, theirs] = [await pack(mine), await pack(mine), await pack(other)];
  await bought(mine, -1_000_000, refunded, "REFUND");
  // Refund rows of the other account that name the same purchases.
  await bought(other, -PACK, open, "REFUND");
  await bought(other, -PACK, refunded, "REFUND");
  const session = randomUUID();
  await sql("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'completed', now(), now())", [session, other.id]);
  await sql(
    "INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, settled_micro, status, from_purchased, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, 'm', $3, $3, 'SETTLED', true, now(), now())",
    [session, other.id, PACK]);
  const before_ = await userRows(other);
  assert.deepEqual(await botTopups(query, mine.id, BOT_PACK, 20_000_000n), [
    { reference: refunded, left: 0n, closed: true }, { reference: open, left: BigInt(PACK), closed: false }]);
  assert.deepEqual((await botTopups(query, other.id, BOT_PACK, 20_000_000n)).map((row) => row.reference), [theirs]);
  assert.deepEqual(await userRows(other), before_);
});

test("a balance takes settled usage of its owner and the ledger rows of its own company", skip, async () => {
  const [mine, other] = [await db!.person("PRO"), await db!.person("PRO")];
  for (const user of [mine, other]) {await bought(user, 5_000_000, "plan");}
  await used(mine, 400, "RESERVED");
  await used(other, 700);
  assert.equal(await availableMicro(query, mine.id), 5_000_000n);
  assert.equal(await availableMicro(query, other.id), 4_999_300n);
  const [rich, poor] = [await company(), await company()];
  await companyBought(rich, 90_000_000, "a");
  await companyBought(poor, 1000, "a");
  assert.equal(await availableMicro(query, randomUUID(), poor), 1000n);
  const before_ = await companyRows(rich);
  await companyLedger(routeCtx({ query }), poor, 500, "b", { description: null, amountUsdCents: null, receiptUrl: null });
  assert.deepEqual((await companyRows(poor)).at(-1), { reference_id: "b", amount: 500, balance: 1500 });
  assert.deepEqual(await companyRows(rich), before_);
});

const report = (user: Person, body: { id: string; ms: number; jobId: string | null }) =>
  db!.call(user, "POST", "/internal/browser/usage", body, {},
    { env: { INTERNAL_API_SECRET: SECRET }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
const browserRows = (user: Person) => sql("SELECT cost_micro_credits::int AS cost, job_id FROM ai_usage WHERE user_id = $1 AND source = 'browser'", [user.id]);

/** A running turn that holds 1000, of a person or of their company. */
const job = async (user: Person, ofCompany: string | null): Promise<string> => {
  const id = randomUUID();
  await sql("INSERT INTO ai_jobs (id, type, queue, user_id, company_id, status, max_attempts, payload) VALUES ($1, 'chat', 'ai', $2, $3, 'RUNNING', 3, '{}')", [id, user.id, ofCompany]);
  await sql("INSERT INTO credit_reservations (job_id, user_id, company_id, amount_micro, status) VALUES ($1, $2, $3, 1000, 'RESERVED')", [id, user.id, ofCompany]);
  return id;
};

test("browser time of a job of another person or another company is paid from the own balance, without that job", skip, async () => {
  const [broke, owner] = [await db!.person("PRO"), await db!.person("PRO")];
  const admin = await db!.employer(`browser-${randomUUID()}`, `b@${randomUUID()}.example`);
  const companyId = String(admin.companyId);
  await companyBought(companyId, 90_000_000, "a");
  const jobs = [await job(owner, null), await job(admin, companyId)];
  const held = () => sql("SELECT job_id, amount_micro::int AS amount, status FROM credit_reservations WHERE job_id = ANY($1::uuid[]) ORDER BY job_id", [jobs]);
  const before_ = [await held(), await companyRows(companyId)];
  for (const jobId of jobs) {
    const res = await report(broke, { id: randomUUID(), ms: 20_000, jobId });
    assert.deepEqual([res.status, res.data.creditsLeft], [200, false]);
  }
  assert.deepEqual(await browserRows(broke), []);
  assert.deepEqual([await held(), await companyRows(companyId)], before_);
});

test("a browser id another person used counts nothing of theirs", skip, async () => {
  const [rich, broke] = [await db!.person("PRO"), await db!.person("PRO")];
  await bought(rich, 1_000_000, "plan");
  const id = randomUUID();
  await report(rich, { id, ms: 60_000, jobId: null });
  const before_ = await browserRows(rich);
  assert.equal((await report(broke, { id, ms: 20_000, jobId: null })).data.creditsLeft, false);
  assert.deepEqual([await browserRows(rich), await browserRows(broke)], [before_, []]);
});
