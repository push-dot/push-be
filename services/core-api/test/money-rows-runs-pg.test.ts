// What a Code or project run holds and charges stays with its owner and its state, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import type { CoreEnv } from "../src/handler.ts";
import type { KeyCtx } from "../src/openrouter-keys.ts";
import { closeStrandedRuns } from "../src/project-run-close.ts";
import { releaseRunCredits, reserveRunCredits } from "../src/project-run-credits.ts";
import { chargeRun, closeSoon, endRun, freeLostRun, setDelivers, settleDueRuns, settleLeftRuns } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import { routeCtx } from "../test-support/route-ctx.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const HELD = 1_800_000;
const TOKENS = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV: CoreEnv = {
  GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  GITHUB_APP_WEBHOOK_SECRET: "s", OPENROUTER_PROVISIONING_KEY: "p",
};

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows.map((row) => ({ ...row }));
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

/** OpenRouter answers a spend of 0.01 dollars; every other call is recorded. */
const jobs = (query: Query = db!.ownRuns) => {
  const urls: Array<string> = [];
  const work: Array<Promise<unknown>> = [];
  const ctx: KeyCtx = {
    env: ENV,
    deps: {
      query, transaction: db!.pg.transaction, now: () => new Date(), sleep: async () => undefined,
      waitUntil: (one) => { work.push(one); },
      fetch: async (url, init) => {
        urls.push(String(url));
        return init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ data: { usage: 0.01 } });
      },
    },
  };
  return { ctx, urls, finish: async () => { await Promise.all(work); } };
};

type Run = { status?: string; ended?: number; created?: number; delivers?: boolean; lost?: boolean; lostFree?: boolean; lostAt?: number };
const codeRun = async (user: Person, { status = "RESERVED", ended, created = 46, delivers = false, lostFree, lostAt }: Run = {}): Promise<string> => {
  const [id, session] = [randomUUID(), randomUUID()];
  await sql("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'running', now(), now())", [session, user.id]);
  await sql(
    `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, managed_key_hash, created_at, updated_at, charge_rule, ended_at, delivers, lost_free, lost_at)
     VALUES ($1, $2, $3, 'm', $4, $5, 'hash', $6, $6, 2, $7, $8, $9, $10)`,
    [id, session, user.id, HELD, status, ago(created), ended === undefined ? null : ago(ended), delivers, lostFree ?? null, lostAt === undefined ? null : ago(lostAt)]);
  return id;
};
const stateOf = async (id: string) => (await sql(
  "SELECT status, ended_at, amount_micro::int AS held, settled_micro::int AS charged, delivers, lost_free, lost_at FROM code_run_credits WHERE run_id = $1", [id]))[0];
const person = async (): Promise<Person> => {
  const user = await db!.person("PRO");
  await sql(
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', 5000000, 5000000, 'run-money', now())",
    [user.id]);
  return user;
};

test("a run is ended, marked lost and marked as delivering only by its owner", skip, async () => {
  const [mine, other] = [await person(), await person()];
  const [open, quiet, delivering] = [await codeRun(mine), await codeRun(mine), await codeRun(mine, { delivers: true, ended: 10, lostAt: 10 })];
  await codeRun(other);
  const before_ = [await stateOf(open), await stateOf(quiet), await stateOf(delivering)];
  const { ctx } = jobs();
  assert.equal(await endRun(ctx, "code_run", { id: open, userId: other.id }, TOKENS, { table: 2000n, container: 0n }), false);
  assert.equal(await freeLostRun(ctx, { id: open, userId: other.id }, "runner_gone"), false);
  await setDelivers(ctx, { id: quiet, userId: other.id }, true);
  await setDelivers(ctx, { id: delivering, userId: other.id }, false);
  assert.deepEqual([await stateOf(open), await stateOf(quiet), await stateOf(delivering)], before_);
});

test("a released hold is not ended, and a settled hold keeps its amount", skip, async () => {
  const [mine, other] = [await person(), await person()];
  const [released, settled] = [await codeRun(mine, { status: "RELEASED" }), await codeRun(mine, { status: "SETTLED", ended: 1 })];
  const theirs = await codeRun(other, { created: 1 });
  const before_ = [await stateOf(released), await stateOf(settled), await stateOf(theirs)];
  const run = jobs();
  assert.equal(await endRun(run.ctx, "code_run", { id: released, userId: mine.id }, TOKENS, { table: 2000n, container: 0n }), false);
  closeSoon(run.ctx, "code_run", settled);
  await run.finish();
  assert.deepEqual([await stateOf(released), await stateOf(settled), await stateOf(theirs)], before_);
});

test("freeing a run that was charged leaves the usage row of another account under its number", skip, async () => {
  const [mine, other] = [await person(), await person()];
  const id = await codeRun(mine, { status: "SETTLED", ended: 10, delivers: true, lostAt: 10 });
  await sql(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source) VALUES ($1, $2, 'OPENROUTER', 'm', true, 0, 0, 700, 'SETTLED', now(), 'chat')",
    [id, other.id]);
  await setDelivers(jobs().ctx, { id, userId: mine.id }, false);
  assert.equal((await stateOf(id)).lost_free, true);
  assert.deepEqual(await sql("SELECT cost_micro_credits::int AS cost FROM ai_usage WHERE user_id = $1", [other.id]), [{ cost: 700 }]);
});

test("the free lost runs of a day are counted from the start of that day", skip, async () => {
  const [mine, other] = [await person(), await person()];
  for (const _ of [1, 2]) {await codeRun(mine, { status: "SETTLED", ended: 3000, lostFree: true, lostAt: 3000 });}
  const theirs = await codeRun(other);
  const before_ = await stateOf(theirs);
  assert.equal(await freeLostRun(jobs().ctx, { id: await codeRun(mine), userId: mine.id }, "runner_gone"), true);
  assert.deepEqual(await stateOf(theirs), before_);
});

test("settling one person's runs leaves another's, and a run that just ended waits", skip, async () => {
  const [mine, other] = [await person(), await person()];
  const [due, fresh] = [await codeRun(mine, { ended: 10 }), await codeRun(mine, { ended: 1 })];
  const theirs = await codeRun(other, { ended: 10 });
  const before_ = await stateOf(theirs);
  await settleLeftRuns(jobs().ctx, mine.id);
  assert.deepEqual([(await stateOf(due)).status, (await stateOf(fresh)).status], ["SETTLED", "RESERVED"]);
  assert.deepEqual(await stateOf(theirs), before_);
  await settleDueRuns(jobs().ctx);
});

type Project = { id: string; user: Person };
const project = async ({ state = "APPROVAL_REQUIRED", age = 60, workflow = false } = {}): Promise<Project> => {
  const user = await db!.person("PRO");
  const [plan, id] = [randomUUID(), randomUUID()];
  await sql("INSERT INTO project_blueprints (id, user_id, title) VALUES ($1, $2, 'Plan')", [plan, user.id]);
  await sql(
    "INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner, repo_full_name, workflow_run_id, started_at) VALUES ($1, $2, $3, 'PUSH', 'p', 'h', $4, 'GITHUB_ACTIONS', 'ada/money', $5, $6)",
    [id, user.id, plan, state, workflow ? Math.floor(Math.random() * 1e12) : null, state === "APPROVAL_REQUIRED" ? null : ago(age)]);
  await sql(
    "INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, managed_key_hash, created_at, updated_at) VALUES ($1, $2, 100, 'RESERVED', 'hash', $3, $3)",
    [id, user.id, ago(age)]);
  return { id, user };
};
const held = async (id: string) => (await sql("SELECT status, ended_at, settled_micro::int AS charged FROM project_run_credits WHERE run_id = $1", [id]))[0];
const cliRun = async (id: string) => (await sql("SELECT state, revision, credit_used, updated_at FROM cli_runs WHERE id = $1", [id]))[0];
const quiet = () => ({ env: ENV, now: new Date(), deps: { query: (text: string, params?: Array<unknown>) => db!.pg.query(text, params) } });

test("a charge writes on the cli run of its own account only", skip, async () => {
  const [mine, theirs] = [await project({ age: 1 }), await project({ age: 1 })];
  await sql("UPDATE project_run_credits SET user_id = $2 WHERE run_id = $1", [theirs.id, mine.user.id]);
  const before_ = [await cliRun(theirs.id), await cliRun(mine.id), await held(mine.id)];
  await db!.pg.transaction!((q) => chargeRun(q, "project_run", theirs.id, { model: 10n, container: 0n }, new Date()));
  assert.deepEqual([await cliRun(theirs.id), await cliRun(mine.id), await held(mine.id)], before_);
});

test("releasing a hold changes a reserved hold only", skip, async () => {
  const [settled, open, other] = [await project(), await project(), await project()];
  await sql("UPDATE project_run_credits SET status = 'SETTLED' WHERE run_id = $1", [settled.id]);
  const before_ = [await held(settled.id), await held(other.id)];
  const ctx = quiet();
  await releaseRunCredits(ctx, settled.id);
  await releaseRunCredits(ctx, open.id);
  assert.equal((await held(open.id)).status, "RELEASED");
  assert.deepEqual([await held(settled.id), await held(other.id)], before_);
});

test("a run does not start without credits", skip, async () => {
  const [spent, other] = [await db!.person("FREE"), await project({ age: 1 })];
  await sql(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source) VALUES (gen_random_uuid(), $1, 'OPENROUTER', 'm', true, 0, 0, 1800000, 'SETTLED', now(), 'chat')",
    [spent.id]);
  const before_ = await held(other.id);
  const id = randomUUID();
  const ctx = routeCtx({ query: db!.pg.query, transaction: db!.pg.transaction }, ENV, spent.id);
  await assert.rejects(reserveRunCredits(ctx, id, "FREE"), { status: 402 });
  assert.equal(await held(id), undefined);
  assert.deepEqual(await held(other.id), before_);
});

/** The hourly close, with `change` made after it chose the run and just before it releases the hold. */
const closeWith = async (run: Project, change: string): Promise<void> => {
  let done = false;
  const query: Query = async (text, params = []) => {
    if (!done && text.includes("SET status = 'RELEASED'") && params[0] === run.id) {
      done = true;
      await sql(change, [run.id]);
    }
    return db!.pg.query(text, params);
  };
  await closeStrandedRuns({ ...quiet(), deps: { ...jobs().ctx.deps, query } });
  assert.equal(done, true);
};

test("the close of a run that never started keeps a hold that was settled, ended or approved in between", skip, async () => {
  const other = await project({ age: 1 });
  const before_ = [await held(other.id), await cliRun(other.id)];
  for (const [change, status] of [
    ["UPDATE project_run_credits SET status = 'SETTLED' WHERE run_id = $1", "SETTLED"],
    ["UPDATE project_run_credits SET ended_at = now() WHERE run_id = $1", "RESERVED"],
    ["UPDATE cli_runs SET state = 'RUNNING', started_at = now() WHERE id = $1", "RESERVED"],
  ] as const) {
    const run = await project();
    await closeWith(run, change);
    assert.equal((await held(run.id)).status, status, change);
    await sql("DELETE FROM cli_runs WHERE id = $1", [run.id]);
  }
  assert.deepEqual([await held(other.id), await cliRun(other.id)], before_);
});

test("a removed GitHub connection is not used to ask about a run", skip, async () => {
  const [removed, other] = [await project({ state: "RUNNING", workflow: true }), await project({ age: 1 })];
  await sql("INSERT INTO github_installations (user_id, installation_id, deleted_at) VALUES ($1, $2, now())", [removed.user.id, Math.floor(Math.random() * 1e12)]);
  await sql("INSERT INTO github_installations (user_id, installation_id) VALUES ($1, $2)", [other.user.id, Math.floor(Math.random() * 1e12)]);
  const before_ = [await held(removed.id), await cliRun(removed.id), await held(other.id)];
  const run = jobs();
  await closeStrandedRuns({ ...quiet(), deps: run.ctx.deps });
  assert.deepEqual(run.urls.filter((url) => url.includes("github.com")), []);
  assert.deepEqual([await held(removed.id), await cliRun(removed.id), await held(other.id)], before_);
});
