// The first run of a month gets the month's plan credits, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { monthKey } from "../src/billing/credits.ts";
import { reserveRunCredits } from "../src/project-run-credits.ts";
import type { Ctx, UserRow } from "../src/types.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "code-limits-secret";
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const TODAY = new Date();
// The 1st of the next month.
const NEXT = new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() + 1, 1, 1));

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

/** The month's plan credits, all spent. */
const usedUp = (user: Person, month: Date) => db!.pg.query(
  "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', 27000000, 0, $2, $3)",
  [user.id, monthKey(month), month.toISOString()]);
const grants = async (user: Person): Promise<Array<string>> => (await db!.pg.query(
  "SELECT reference_id FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE' ORDER BY seq", [user.id])).rows.map((row) => String(row.reference_id));

const start = async (user: Person, now = TODAY) => {
  const [runId, sessionId] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'running', now(), now())", [sessionId, user.id]);
  return db!.call(user, "POST", "/internal/code-runs", { runId, sessionId, model: MODEL, repoFullName: null }, { now: () => now },
    { env: { INTERNAL_API_SECRET: SECRET }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
};

test("a Code run of a user with no ledger row writes the month's credits, once", { skip }, async () => {
  const user = await db!.person("PRO");
  const first = await start(user);
  assert.deepEqual([first.status, first.data.reservedMicro], [201, "12000000"], JSON.stringify(first.body));
  assert.deepEqual(await grants(user), [monthKey(TODAY)]);
  assert.equal((await start(user)).status, 201);
  assert.deepEqual(await grants(user), [monthKey(TODAY)]);
});

test("on the 1st, a Code run of a user who used up last month writes the new month's credits", { skip }, async () => {
  const user = await db!.person("PRO");
  await usedUp(user, TODAY);
  const first = await start(user, NEXT);
  assert.deepEqual([first.status, first.data.reservedMicro], [201, "12000000"], JSON.stringify(first.body));
  assert.deepEqual(await grants(user), [monthKey(TODAY), monthKey(NEXT)]);
});

test("a Code run with this month's credits used up is still 402", { skip }, async () => {
  const user = await db!.person("PRO");
  await usedUp(user, TODAY);
  const refused = await start(user);
  assert.deepEqual([refused.status, refused.error?.code], [402, "INSUFFICIENT_CREDITS"]);
  assert.deepEqual(await grants(user), [monthKey(TODAY)]);
});

test("two Code runs at the same time write one grant", { skip }, async () => {
  const user = await db!.person("PRO");
  const both = await Promise.all([start(user), start(user)]);
  assert.deepEqual(both.map((one) => one.status), [201, 201]);
  assert.deepEqual(await grants(user), [monthKey(TODAY)]);
});

test("a Code run under a live store subscription writes its period's credits, and GET /billing adds none", { skip }, async () => {
  const user = await db!.person("PRO");
  const token = `sub-${crypto.randomUUID()}`;
  await db!.pg.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status, expires_at) VALUES (gen_random_uuid(), $1, 'APP_STORE', $2, 'push.pro.monthly', 'ACTIVE', $3)",
    [user.id, token, new Date(TODAY.getTime() + 20 * 86_400_000).toISOString()]);
  assert.equal((await start(user)).status, 201);
  const written = await grants(user);
  assert.equal(written.length, 1);
  assert.ok(written[0].startsWith(`period:${token}:`), written[0]);
  assert.equal((await db!.call(user, "GET", "/billing")).status, 200);
  assert.deepEqual(await grants(user), written);
});

test("reserveRunCredits writes the month's credits before it reads the balance", { skip }, async () => {
  const user = await db!.person("PRO");
  const [project, runId] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title) VALUES ($1, $2, 'Plan')", [project, user.id]);
  await db!.pg.query("INSERT INTO cli_runs (id, user_id, project_id, provider, prompt, payload_hash, state, runner) VALUES ($1, $2, $3, 'PUSH', 'p', 'h', 'APPROVAL_REQUIRED', 'GITHUB_ACTIONS')", [runId, user.id, project]);
  const row: UserRow = {
    id: user.id, displayName: "bot test", locale: "ko", email: "", provider: "test", plan: user.plan,
    subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null,
  };
  const url = new URL("https://core.example/");
  const ctx: Ctx = { request: new Request(url), env: {}, deps: { query: db!.pg.query, transaction: db!.pg.transaction }, rid: "rid", url, user: row, now: TODAY };
  assert.equal(await reserveRunCredits(ctx, runId, "PRO"), 12_000_000n);
  assert.deepEqual(await grants(user), [monthKey(TODAY)]);
});

// The start route is not here: approvals_kind_chk (db/migrations) has no PROJECT_RUN, so no approval for it can be stored.
test("on the 1st, a user who used up last month can choose the credit path and create a project run", { skip }, async () => {
  const user = await db!.person("PRO");
  await usedUp(user, TODAY);
  const project = crypto.randomUUID();
  await db!.pg.query("INSERT INTO project_blueprints (id, user_id, title, source, repo_full_name, repo_default_branch) VALUES ($1, $2, 'Plan', 'GRAPH', 'ada/proj', 'main')", [project, user.id]);
  const post = (path: string, body: unknown) => db!.call(user, "POST", path, body, { now: () => NEXT }, { env: { PROJECT_RUNS_ENABLED: "true" } });

  const access = await post(`/projects/blueprints/${project}/access`, { path: "CREDIT" });
  assert.equal(access.status, 200, JSON.stringify(access.body));
  assert.deepEqual(await grants(user), [monthKey(TODAY), monthKey(NEXT)]);
  // Taken back, so the run route has to write it itself.
  await db!.pg.query("DELETE FROM billing_ledger WHERE user_id = $1 AND reference_id = $2", [user.id, monthKey(NEXT)]);
  const run = await post(`/projects/blueprints/${project}/runs`, { runner: "GITHUB_ACTIONS" });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.deepEqual(await grants(user), [monthKey(TODAY), monthKey(NEXT)]);
});

// The bot chat route answers once the job is written; nothing streams from core.
const chat = (user: Person, now: Date) => db!.call(user, "POST", "/bots/push/messages/stream", { text: "안녕" }, { now: () => now },
  { env: { QUEUE_BACKEND: "redis", MANAGED_AI: "1" } });

/** Both routes at once, each in its own transaction on its own pool connection. */
const chatAndRun = async (user: Person, runFirst: boolean) => {
  const [first, second] = await Promise.all(runFirst ? [start(user, NEXT), chat(user, NEXT)] : [chat(user, NEXT), start(user, NEXT)]);
  const [run, sent] = runFirst ? [first, second] : [second, first];
  assert.deepEqual([sent.status, run.status], [202, 201], JSON.stringify([sent.body, run.body]));
  assert.equal((await db!.pg.query("SELECT 1 FROM ai_jobs WHERE user_id = $1", [user.id])).rows.length, 1);
};

test("a chat message and a Code run at the same moment on the 1st write one entry", { skip }, async () => {
  for (let index = 0; index < 10; index += 1) {
    const user = await db!.person("PRO");
    await usedUp(user, TODAY);
    await chatAndRun(user, index % 2 === 1);
    assert.deepEqual(await grants(user), [monthKey(TODAY), monthKey(NEXT)]);
  }
});

test("a chat message and a Code run at the same moment write one entry for a user with no ledger row", { skip }, async () => {
  for (let index = 0; index < 10; index += 1) {
    const user = await db!.person("PRO");
    await chatAndRun(user, index % 2 === 1);
    assert.deepEqual(await grants(user), [monthKey(NEXT)]);
  }
});
