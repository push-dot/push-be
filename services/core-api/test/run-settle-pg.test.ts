// What a Code or project run costs, on a migrated Postgres (BILLING_PG_URL): the spend of its own key x 3 and the container time x 1, charged once.
// A run from before 2026-12-23 keeps charge_rule 1: both x 2.5.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Row } from "../src/db.ts";
import type { CoreEnv } from "../src/handler.ts";
import { RUN_CHARGE_RULE } from "../src/credit-multiplier.ts";
import { availableMicro } from "../src/jobs/credits.ts";
import type { KeyCtx } from "../src/openrouter-keys.ts";
import { closeSoon, endRun, settleDueRuns, settleLeftRuns } from "../src/run-settle.ts";
import type { RunKind } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const HELD = 1_800_000;
const TOKENS = { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 100 };
const MINUTE = 60_000;
const later = (minutes: number): Date => new Date(Date.now() + minutes * MINUTE);

let db: BotsPg | undefined;
let endTurn: (() => Promise<void>) | undefined;
before(async () => {
  if (!URL_) {return;}
  db = await botsPg(URL_);
  endTurn = await turnForRunJobs(db.pg);
});
after(async () => {
  await endTurn?.();
  await db?.close();
});

/** OpenRouter's key routes: usage() is asked once per read, in dollars; anything not a number is an unusable answer. */
const world = (usage: () => number | string | undefined, at = new Date()) => {
  const calls: Array<string> = [];
  const waits: Array<number> = [];
  const work: Array<Promise<unknown>> = [];
  const env: CoreEnv = { APP_ENV: "production", OPENROUTER_PROVISIONING_KEY: "p" };
  const ctx: KeyCtx = {
    env,
    deps: {
      query: db!.ownRuns, transaction: db!.pg.transaction, now: () => at,
      sleep: async (ms) => { waits.push(ms); },
      waitUntil: (one) => { work.push(one); },
      fetch: async (_url, init) => {
        const method = init?.method ?? "GET";
        calls.push(method);
        if (method === "DELETE") {return new Response(null, { status: 204 });}
        return Response.json({ data: method === "GET" ? { usage: usage() } : {} });
      },
    },
  };
  return { ctx, calls, waits, finish: async () => { await Promise.all(work); } };
};

const reserved = async (user: Person, kind: RunKind, held = HELD, minutesAgo = 5, rule = RUN_CHARGE_RULE): Promise<string> => {
  const id = crypto.randomUUID();
  const at = new Date(Date.now() - minutesAgo * MINUTE).toISOString();
  if (kind === "code_run") {
    const session = crypto.randomUUID();
    await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'completed', now(), now())", [session, user.id]);
    await db!.pg.query(
      `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, managed_key_hash, created_at, updated_at, charge_rule)
       VALUES ($1, $2, $3, 'deepseek/deepseek-v4.1-flash-1017', $4, 'RESERVED', 'hash', $5, $5, $6)`, [id, session, user.id, held, at, rule]);
    return id;
  }
  const plan = crypto.randomUUID();
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title) VALUES ($1, $2, 'Plan')", [plan, user.id]);
  await db!.pg.query(
    "INSERT INTO cli_runs (id, user_id, project_id, provider, runner, state, prompt, payload_hash, created_at, updated_at) VALUES ($1, $2, $3, 'PUSH', 'GITHUB_ACTIONS', 'VERIFIED', 'p', 'h', $4, $4)",
    [id, user.id, plan, at]);
  await db!.pg.query(
    "INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, managed_key_hash, created_at, updated_at, charge_rule) VALUES ($1, $2, $3, 'RESERVED', 'hash', $4, $4, $5)",
    [id, user.id, held, at, rule]);
  return id;
};
const paid = async (plan = "PRO", balance = 5_000_000): Promise<Person> => {
  const user = await db!.person(plan);
  await db!.pg.query(
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES ($1, $2, 'PURCHASE', $3, $3, 'run-test', now())",
    [crypto.randomUUID(), user.id, balance]);
  return user;
};
const row = async (kind: RunKind, id: string): Promise<Row> => (await db!.pg.query(`SELECT * FROM ${kind}_credits WHERE run_id = $1`, [id])).rows[0];
const usageRows = async (user: Person): Promise<Array<Row>> =>
  (await db!.pg.query("SELECT cost_micro_credits::int AS cost, source, input_tokens, cache_read_tokens FROM ai_usage WHERE user_id = $1", [user.id])).rows;
const end = (ctx: KeyCtx, kind: RunKind, user: Person, id: string, container = 0n): Promise<boolean> =>
  endRun(ctx, kind, { id, userId: user.id }, TOKENS, { table: 2000n, container });

for (const [kind, rule, container, held, charge] of [
  ["code_run", 2, 4000n, 16_000n, 34_000], ["project_run", 2, 0n, 12_000n, 30_000],
  ["code_run", 1, 4000n, 20_000n, 35_000], ["project_run", 1, 0n, 10_000n, 25_000],
] as const) {
  test(`a ${kind} of rule ${rule} is charged once by its own rule, however often it is settled`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await paid();
    const id = await reserved(user, kind, HELD, 5, rule);
    const { ctx, calls, finish } = world(() => 0.01);
    assert.equal(await end(ctx, kind, user, id, container), true);
    assert.equal(await end(ctx, kind, user, id, container), false);
    // The hold is down to twice the estimate at once, so the next message is not refused.
    assert.equal(await availableMicro(db.pg.query, user.id), 5_000_000n - held);
    closeSoon(ctx, kind, id);
    await finish();
    assert.deepEqual(calls, ["PATCH"]);
    // Two jobs at the same time, and one later with another number.
    const job = world(() => 0.01, later(6));
    await Promise.all([settleDueRuns(job.ctx), settleDueRuns(job.ctx)]);
    await settleDueRuns(world(() => 0.02, later(60)).ctx);
    const done = await row(kind, id);
    assert.deepEqual([done.status, Number(done.settled_micro), done.key_revoked], ["SETTLED", charge, true]);
    assert.deepEqual(await usageRows(user), [{ cost: charge, source: kind, input_tokens: 1000, cache_read_tokens: 2000 }]);
    assert.equal(await availableMicro(db.pg.query, user.id), 5_000_000n - BigInt(charge));
    // The key is off before its number is read, and goes after the charge.
    assert.equal(job.calls[0], "PATCH");
    assert.equal(job.calls.at(-1), "DELETE");
  });
}

test("no run is charged in the first five minutes, when a late request can still be missing from the number", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await paid();
  const id = await reserved(user, "code_run");
  await end(world(() => 0.01).ctx, "code_run", user, id);
  const early = world(() => 0.01, later(4));
  await settleDueRuns(early.ctx);
  await settleLeftRuns(early.ctx, user.id);
  assert.equal((await row("code_run", id)).status, "RESERVED");
  assert.deepEqual(early.calls, []);
  await settleDueRuns(world(() => 0.02, later(6)).ctx);
  assert.equal(Number((await row("code_run", id)).settled_micro), 60_000);
});

test("a stopped run without a token count holds twice what its key spent so far", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await paid();
  const id = await reserved(user, "code_run");
  const { ctx, waits, finish } = world(() => 0.01);
  await endRun(ctx, "code_run", { id, userId: user.id }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { table: 0n, container: 4000n });
  assert.equal(Number((await row("code_run", id)).amount_micro), HELD);
  closeSoon(ctx, "code_run", id);
  await finish();
  assert.deepEqual(waits, [8000]);
  assert.equal(Number((await row("code_run", id)).amount_micro), 64_000);
  // More than the hold came in late: it is still charged.
  await settleDueRuns(world(() => 0.05, later(6)).ctx);
  assert.equal(Number((await row("code_run", id)).settled_micro), 154_000);
});

for (const [name, usage] of [["zero", 0], ["missing", undefined], ["not a number", "n/a"]] as const) {
  test(`a ${name} cost with tokens used waits ten minutes, then the price table is used and a log line says so`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await paid();
    const id = await reserved(user, "code_run");
    await end(world(() => usage).ctx, "code_run", user, id, 4000n);
    await settleDueRuns(world(() => usage, later(6)).ctx);
    assert.equal((await row("code_run", id)).status, "RESERVED");
    const errors = t.mock.method(console, "error", () => undefined);
    await settleDueRuns(world(() => usage, later(11)).ctx);
    assert.equal(Number((await row("code_run", id)).settled_micro), 10_000);
    assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).startsWith("run cost missing, charged by the price table: code_run")));
  });
}

test("a charge is never more than the amount held at the start, nor more than the balance", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const rich = await paid();
  const held = await reserved(rich, "project_run");
  const high = world(() => 3);
  await end(high.ctx, "project_run", rich, held);
  await settleDueRuns(world(() => 3, later(6)).ctx);
  assert.equal(Number((await row("project_run", held)).settled_micro), HELD);
  const poor = await paid("FREE", HELD);
  const all = await reserved(poor, "code_run");
  await end(high.ctx, "code_run", poor, all);
  // Something else took most of the balance while the number was not final.
  await db.pg.query(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at) VALUES ($1, $2, 'OPENROUTER', 'm', true, 1, 1, 1700000, 'SETTLED', now())",
    [crypto.randomUUID(), poor.id]);
  await settleDueRuns(world(() => 3, later(6)).ctx);
  assert.equal(Number((await row("code_run", all)).settled_micro), 100_000);
  assert.equal(await availableMicro(db.pg.query, poor.id), 0n);
});

test("a Code run whose runner died is settled before the next run, a running one is left alone", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await paid();
  const dead = await reserved(user, "code_run", HELD, 46);
  const alive = await reserved(user, "code_run", HELD, 20);
  await settleLeftRuns(world(() => 0.01).ctx, user.id);
  // Free, as a run lost with its runner (lost-run-pg.test.ts).
  assert.equal((await row("code_run", dead)).status, "SETTLED");
  assert.equal(Number((await row("code_run", dead)).settled_micro), 0);
  assert.equal((await row("code_run", alive)).status, "RESERVED");
});

test("a session is free to delete once its run ended, and the open charge stays", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await paid();
  const id = await reserved(user, "code_run");
  const path = `/code/sessions/${String((await row("code_run", id)).session_id)}`;
  assert.equal((await db.call(user, "DELETE", path)).status, 409);
  await end(world(() => 0.01).ctx, "code_run", user, id);
  assert.equal((await db.call(user, "DELETE", path)).status, 204);
  await settleDueRuns(world(() => 0.01, later(6)).ctx);
  assert.deepEqual((await usageRows(user)).map((one) => one.cost), [30_000]);
});

test("a run whose model calls were all refused keeps only its container time and gives the rest of the hold back", { skip: URL_ ? false : SKIP }, async () => {
  const user = await paid();
  const id = await reserved(user, "code_run");
  const container = 40_000n;
  const w = world(() => 0);
  assert.equal(await endRun(w.ctx, "code_run", { id, userId: user.id }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { table: 0n, container }), true);
  closeSoon(w.ctx, "code_run", id);
  await w.finish();
  // Seconds after the end, not at the charge: the hold is down to the container time.
  assert.equal(String((await row("code_run", id)).amount_micro), "40000");
  assert.equal(String(await availableMicro(db!.pg.query, user.id)), String(5_000_000 - 40_000));

  await settleDueRuns(world(() => 0, later(10)).ctx);
  assert.equal((await row("code_run", id)).status, "SETTLED");
  assert.equal(String((await row("code_run", id)).settled_micro), "40000");
  assert.equal(String(await availableMicro(db!.pg.query, user.id)), String(5_000_000 - 40_000));
});
