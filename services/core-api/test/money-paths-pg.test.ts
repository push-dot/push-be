// Money paths on a migrated Postgres (BILLING_PG_URL): what a person or we would lose if one of these lines were wrong.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botTopups, ensureMonthlyGrant, grantPeriod, keyLevel, periodKey } from "../src/billing/credits.ts";
import { sweepPaymentRecords } from "../src/billing/payment-retention.ts";
import { availableMicro, reserveCredits } from "../src/jobs/credits.ts";
import type { KeyCtx } from "../src/openrouter-keys.ts";
import { endRun, freeLostRun, settleDueRuns } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const NOW = new Date("2026-11-09T12:00:00Z");
const TOKENS = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 };

let db: BotsPg | undefined;
const companies: Array<string> = [];
let endTurn: (() => Promise<void>) | undefined;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  endTurn = await turnForRunJobs(db.pg);
});
after(async () => {
  await endTurn?.();
  if (!db) {return;}
  await db.pg.query("DELETE FROM billing_ledger WHERE company_id = ANY($1::uuid[])", [companies]);
  await db.pg.query("DELETE FROM companies WHERE id = ANY($1::uuid[])", [companies]);
  await db.close();
});

const company = async (member?: Person): Promise<string> => {
  const id = crypto.randomUUID();
  companies.push(id);
  await db!.pg.query("INSERT INTO companies (id, name) VALUES ($1, 'money')", [id]);
  if (member) {await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')", [id, member.id]);}
  return id;
};

const ledger = (owner: { user?: string; company?: string }, amount: number, reference: string = crypto.randomUUID(), at = "now()") =>
  db!.pg.query(
    `INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id, created_at)
     VALUES ($1, $2, $3, 'PURCHASE', $4, $4, $5, ${at})`,
    [crypto.randomUUID(), owner.user ?? null, owner.company ?? null, amount, reference]);

const used = (user: string, micro: number) => db!.pg.query(
  "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at) VALUES ($1, $2, 'OPENAI', 'm', true, 1, 1, $3, 'SETTLED', now())",
  [crypto.randomUUID(), user, micro]);

const held = async (user: string, companyId: string, micro: number): Promise<void> => {
  const job = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO ai_jobs (id, type, queue, user_id, company_id, status, max_attempts, payload, updated_at) VALUES ($1, 'chat', 'q:chat', $2, $3, 'RUNNING', 3, '{}', now())",
    [job, user, companyId]);
  await db!.pg.query("INSERT INTO credit_reservations (job_id, user_id, company_id, amount_micro, status) VALUES ($1, $2, $3, $4, 'RESERVED')", [job, user, companyId, micro]);
};

const grants = async (companyId: string): Promise<Array<[string, number]>> =>
  (await db!.pg.query("SELECT reference_id, amount_micro_credits::int AS n FROM billing_ledger WHERE company_id = $1 AND user_id IS NULL ORDER BY seq", [companyId]))
    .rows.map((row) => [String(row.reference_id), Number(row.n)]);

test("a company's balance is its own rows less what its members used and what its running turns hold", SKIP, async () => {
  const member = await db!.person("PRO");
  const id = await company(member);
  await ledger({ company: id }, 1000);
  await used(member.id, 100);
  await held(member.id, id, 200);
  assert.equal(await availableMicro(db!.pg.query, member.id, id), 700n);
});

test("a turn starts when the balance is exactly the least it needs", SKIP, async () => {
  const user = await db!.person("FREE");
  await ledger({ user: user.id }, 50);
  assert.equal(await reserveCredits(db!.pg.query, { userId: user.id, amount: 100n, least: 50n }), 50n);
});

test("a company month pays each tier once: an upgrade adds the difference, and a Stripe or whole-month company gets nothing", SKIP, async () => {
  const month = (ownerId: string, plan: string) => ensureMonthlyGrant(db!.pg.query, { audience: "EMPLOYER", plan, ownerId, now: NOW });
  const id = await company();
  await month(id, "BASIC");
  await month(id, "ULTRA");
  await month(id, "ULTRA");
  assert.deepEqual(await grants(id), [["monthly:2026-11:BASIC", 18_000_000], ["monthly:2026-11:PRO", 72_000_000], ["monthly:2026-11:ULTRA", 90_000_000]]);

  const stripe = await company();
  await db!.pg.query("UPDATE companies SET credit_period_start = now() WHERE id = $1", [stripe]);
  await month(stripe, "PRO");
  assert.deepEqual(await grants(stripe), []);

  const whole = await company();
  await ledger({ company: whole }, 90_000_000, "monthly:2026-11");
  await month(whole, "PRO");
  assert.deepEqual(await grants(whole), [["monthly:2026-11", 90_000_000]]);
});

test("an upgrade inside a paid period adds only what the old plan had not paid", SKIP, async () => {
  const id = await company();
  const periodStart = new Date("2026-11-01T00:00:00Z");
  const key = periodKey("sub_up", periodStart);
  const period = (plan: string, carry: number) => grantPeriod(db!.pg.query, { companyId: id, subscriptionId: "sub_up", periodStart, plan, carry, now: NOW });
  await period("PRO", 0);
  const carry = await keyLevel(db!.pg.query, id, key);
  assert.equal(carry, 90_000_000);
  // The replacing subscription's period has another key; what was paid is carried into it.
  await grantPeriod(db!.pg.query, { companyId: id, subscriptionId: "sub_new", periodStart, plan: "ULTRA", carry, now: NOW });
  assert.equal((await grants(id)).reduce((sum, [, amount]) => sum + amount, 0), 180_000_000);
});

test("the 5-year sweep never takes a ledger row that still has its owner", SKIP, async () => {
  const user = await db!.person("FREE");
  const reference = crypto.randomUUID();
  const gone = crypto.randomUUID();
  const sixYears = "now() - interval '6 years'";
  await ledger({ user: user.id }, 10, reference, sixYears);
  const leaver = await db!.person("FREE");
  await ledger({ user: leaver.id }, 10, gone, sixYears);
  await db!.pg.query("DELETE FROM users WHERE id = $1", [leaver.id]);
  await sweepPaymentRecords(db!.pg.query);
  const left = await db!.pg.query("SELECT reference_id FROM billing_ledger WHERE reference_id = ANY($1::text[])", [[reference, gone]]);
  assert.deepEqual(left.rows.map((row) => row.reference_id), [reference]);
});

test("a released Code run takes nothing from a bought pack", SKIP, async () => {
  const user = await db!.person("PRO");
  const token = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES ($1, $2, 'APP_STORE', $3, 'push.bot.credits.topup', 'ACTIVE')",
    [crypto.randomUUID(), user.id, token]);
  await ledger({ user: user.id }, 9_000_000, token);
  await codeRun(user.id, crypto.randomUUID(), 100_000, "RELEASED", { purchased: true });
  const [pack] = await botTopups(db!.pg.query, user.id, "push.bot.credits.topup", 9_000_000n);
  assert.equal(pack.left, 9_000_000n);
});

const codeRun = async (user: string, id: string, amount: number, status: string, extra: { hash?: string; purchased?: boolean } = {}) => {
  const session = crypto.randomUUID();
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'completed', now(), now())", [session, user]);
  await db!.pg.query(
    `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, managed_key_hash, from_purchased, created_at, updated_at)
     VALUES ($1, $2, $3, 'm', $4, $5, $6, $7, now(), now())`, [id, session, user, amount, status, extra.hash ?? null, extra.purchased === true]);
};

/** A Code run that reserved `amount`, and a key service that answers each method with `status` and $0.05 spent. */
const run = async (balance: number, amount: number, status: (method: string) => number = () => 200) => {
  const user = await db!.person("PRO");
  await ledger({ user: user.id }, balance);
  const id = crypto.randomUUID();
  await codeRun(user.id, id, amount, "RESERVED", { hash: "hash" });
  const ctx = (minutes: number): KeyCtx => ({
    env: { APP_ENV: "production", OPENROUTER_PROVISIONING_KEY: "p" },
    deps: {
      query: db!.ownRuns, transaction: db!.pg.transaction, now: () => new Date(Date.now() + minutes * 60_000),
      fetch: async (_url, init) => {
        const method = init?.method ?? "GET";
        return Response.json({ data: { usage: 0.05 } }, { status: status(method) });
      },
    },
  });
  await endRun(ctx(0), "code_run", { id, userId: user.id }, TOKENS, { table: 2000n, container: 0n });
  const row = async () => (await db!.pg.query("SELECT status, settled_micro::int AS charged, key_revoked FROM code_run_credits WHERE run_id = $1", [id])).rows[0];
  return { user, id, ctx, row };
};

test("a run that ends while the balance is already below zero is charged its hold, never less", SKIP, async () => {
  const { user, ctx, row } = await run(100_000, 50_000);
  await used(user.id, 200_000);
  await settleDueRuns(ctx(6));
  assert.equal((await row()).charged, 10_000);
});

test("a key that cannot be turned off is not read yet, and one that cannot be deleted is not marked deleted", SKIP, async () => {
  const on = await run(5_000_000, 50_000, (method) => (method === "PATCH" ? 500 : 200));
  await settleDueRuns(on.ctx(6));
  assert.equal((await on.row()).status, "RESERVED", "the spend of a live key can still grow");

  const kept = await run(5_000_000, 50_000, (method) => (method === "DELETE" ? 500 : 200));
  await settleDueRuns(kept.ctx(6));
  assert.deepEqual([(await kept.row()).status, (await kept.row()).key_revoked], ["SETTLED", false]);
});

test("a run that ended is not made free afterwards, and a stopped run whose spend cannot be read waits a day for it", SKIP, async () => {
  const ended = await run(5_000_000, 50_000);
  assert.equal(await freeLostRun(ended.ctx(0), { id: ended.id, userId: ended.user.id }, "container_gone"), false);

  const stopped = await run(5_000_000, 50_000, (method) => (method === "GET" ? 500 : 200));
  await db!.pg.query(
    "UPDATE code_run_credits SET stopped = true, ended_at = NULL, table_micro = 0, created_at = now() - interval '46 minutes' WHERE run_id = $1", [stopped.id]);
  await settleDueRuns(stopped.ctx(0));
  assert.equal((await stopped.row()).status, "RESERVED");
});
