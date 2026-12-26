// The money lines that no other test held, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { ensureMonthlyGrant, lockOwner, monthGranted } from "../src/billing/credits.ts";
import type { KeyCtx } from "../src/openrouter-keys.ts";
import { endRun, freeLostRun, setDelivers, settleDueRuns } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const NOW = new Date("2026-11-09T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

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

const store = (user: Person, token: string, expires: string) => db!.pg.query(
  "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status, expires_at) VALUES ($1, $2, 'APP_STORE', $3, 'ios.pro', 'ACTIVE', $4)",
  [crypto.randomUUID(), user.id, token, expires]);
const ledger = (user: Person, reference: string, at: string) => db!.pg.query(
  "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES ($1, $2, 'PURCHASE', 27000000, 27000000, $3, $4)",
  [crypto.randomUUID(), user.id, reference, at]);
const referencesOf = async (user: Person): Promise<Array<string>> =>
  (await db!.pg.query("SELECT reference_id FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [user.id])).rows.map((row) => String(row.reference_id));
const month = (user: Person) => ({ audience: "PERSONAL" as const, plan: "PRO", ownerId: user.id, now: NOW });

test("a store subscriber whose token was already paid in that month is not paid again", SKIP, async () => {
  const user = await db!.person("PRO");
  const token = crypto.randomUUID();
  await store(user, token, "2026-12-05T00:00:00Z");
  await ledger(user, token, "2026-11-05T00:00:00Z");
  assert.equal(await monthGranted(db!.pg.query, month(user)), true);
  await ensureMonthlyGrant(db!.pg.query, month(user));
  assert.deepEqual(await referencesOf(user), [token]);
});

test("a dead store row is retired, also when the month has its grant already", SKIP, async () => {
  const user = await db!.person("PRO");
  await store(user, crypto.randomUUID(), "2026-10-01T00:00:00Z");
  await ledger(user, "monthly:2026-11", "2026-11-01T00:00:00Z");
  assert.equal(await monthGranted(db!.pg.query, month(user)), false);
  await ensureMonthlyGrant(db!.pg.query, month(user));
  const after_ = await db!.pg.query("SELECT u.plan, s.status FROM users u JOIN iap_subscriptions s ON s.user_id = u.id WHERE u.id = $1", [user.id]);
  assert.deepEqual(after_.rows, [{ plan: "FREE", status: "CANCELED" }]);
});

test("two grants of a company at the same moment take turns and give one", SKIP, async () => {
  const id = crypto.randomUUID();
  companies.push(id);
  await db!.pg.query("INSERT INTO companies (id, name) VALUES ($1, 'money')", [id]);
  const grant = { audience: "EMPLOYER" as const, plan: "BASIC", ownerId: id, now: NOW };
  await db!.pg.transaction!(async (first) => {
    await lockOwner(first, "EMPLOYER", id);
    await ensureMonthlyGrant(first, grant);
    await assert.rejects(db!.pg.transaction!(async (second) => {
      await second("SELECT set_config('lock_timeout', '200ms', true)", []);
      await lockOwner(second, "EMPLOYER", id);
    }), { code: "55P03" });
  });
  await db!.pg.transaction!(async (second) => {
    await lockOwner(second, "EMPLOYER", id);
    await ensureMonthlyGrant(second, grant);
  });
  const rows = await db!.pg.query("SELECT reference_id FROM billing_ledger WHERE company_id = $1", [id]);
  assert.deepEqual(rows.rows.map((row) => row.reference_id), ["monthly:2026-11:BASIC"]);
});

const keys = (): KeyCtx => ({
  env: { APP_ENV: "production", OPENROUTER_PROVISIONING_KEY: "p" },
  deps: {
    query: db!.ownRuns, transaction: db!.pg.transaction, now: () => new Date(),
    fetch: async (_url, init) => (init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ data: { usage: 0.01 } })),
  },
});

const paid = async (): Promise<Person> => {
  const user = await db!.person("PRO");
  await ledger(user, "money-rest", new Date().toISOString());
  return user;
};

type Lost = { status?: string; charged?: number | null; lostAt?: Date | null; lostFree?: boolean | null; delivers?: boolean; stopped?: boolean };
/** A Code run in the state a lost run can be in; `charged` null while it still holds its credits. */
const codeRun = async (user: Person, state: Lost = {}): Promise<string> => {
  const [id, session] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'completed', now(), now())", [session, user.id]);
  await db!.pg.query(
    `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, settled_micro, lost_at, lost_free, delivers, stopped, created_at, updated_at, charge_rule)
     VALUES ($1, $2, $3, 'm', 100000, $4, $5, $6, $7, $8, $9, now(), now(), 2)`,
    [id, session, user.id, state.status ?? "RESERVED", state.charged ?? null, state.lostAt?.toISOString() ?? null, state.lostFree ?? null,
      state.delivers === true, state.stopped === true]);
  return id;
};
const stateOf = async (id: string) => (await db!.pg.query(
  "SELECT status, settled_micro::int AS charged, lost_free, lost_at FROM code_run_credits WHERE run_id = $1", [id])).rows[0];
const CHARGED = { status: "SETTLED", charged: 30_000 };

test("a lost run once decided as not free stays so", SKIP, async () => {
  const user = await paid();
  const id = await codeRun(user, { lostAt: new Date(Date.now() - DAY), lostFree: false });
  assert.equal(await freeLostRun(keys(), { id, userId: user.id }, "container_gone"), false);
  const row = await stateOf(id);
  assert.deepEqual([row.status, row.lost_free], ["RESERVED", false]);
});

test("changes that do not open make a lost run free once, not for a stopped run and not past the day's two", SKIP, async (t) => {
  const logged = t.mock.method(console, "info", () => undefined);
  const lines = (): number => logged.mock.calls.filter((call) => String(call.arguments[0]).includes('"code_run_lost"')).length;

  const user = await paid();
  const yesterday = new Date(Date.now() - DAY);
  const free = await codeRun(user, { status: "SETTLED", charged: 0, lostAt: yesterday, lostFree: true, delivers: true });
  await setDelivers(keys(), { id: free, userId: user.id }, false);
  assert.deepEqual([lines(), new Date(String((await stateOf(free)).lost_at)).getTime()], [0, yesterday.getTime()], "free already");

  const stopped = await codeRun(user, { ...CHARGED, lostAt: new Date(), delivers: true, stopped: true });
  await setDelivers(keys(), { id: stopped, userId: user.id }, false);
  assert.equal((await stateOf(stopped)).charged, 30_000);

  const other = await paid();
  await codeRun(other, { status: "SETTLED", charged: 0, lostAt: new Date(), lostFree: true });
  await codeRun(other, { status: "SETTLED", charged: 0, lostAt: new Date(), lostFree: true });
  const third = await codeRun(other, { ...CHARGED, lostAt: new Date(), delivers: true });
  await setDelivers(keys(), { id: third, userId: other.id }, false);
  assert.equal((await stateOf(third)).charged, 30_000);
  assert.equal(lines(), 0);
});

test("a settled project run says on its own row what it cost", SKIP, async () => {
  const user = await paid();
  const [id, plan] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title) VALUES ($1, $2, 'Plan')", [plan, user.id]);
  await db!.pg.query(
    "INSERT INTO cli_runs (id, user_id, project_id, provider, runner, state, prompt, payload_hash, created_at, updated_at) VALUES ($1, $2, $3, 'PUSH', 'GITHUB_ACTIONS', 'VERIFIED', 'p', 'h', now(), now())",
    [id, user.id, plan]);
  await db!.pg.query(
    "INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, managed_key_hash, created_at, updated_at, charge_rule) VALUES ($1, $2, 100000, 'RESERVED', 'hash', now(), now(), 2)",
    [id, user.id]);
  await endRun(keys(), "project_run", { id, userId: user.id }, { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, { table: 2000n, container: 0n });
  await settleDueRuns({ ...keys(), deps: { ...keys().deps, now: () => new Date(Date.now() + 6 * 60_000) } });
  const row = await db!.pg.query("SELECT credit_used::int AS used, input_tokens::int AS input FROM cli_runs WHERE id = $1", [id]);
  assert.deepEqual(row.rows, [{ used: 30_000, input: 1000 }]);
});
