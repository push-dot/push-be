// A Code run lost through our fault, on a migrated Postgres (BILLING_PG_URL): free, but not one that was stopped, one that left
// changes to approve, or one past the two free of a Korean day.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";

import type { Row } from "../src/db.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { availableMicro } from "../src/jobs/credits.ts";
import type { KeyCtx } from "../src/openrouter-keys.ts";
import { settleDueRuns, settleLeftRuns } from "../src/run-settle.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { turnForRunJobs } from "../test-support/run-jobs.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const SECRET = "lost-run-secret";
const ENV = { INTERNAL_API_SECRET: SECRET, OPENROUTER_PROVISIONING_KEY: "p" } satisfies Partial<CoreEnv>;
const BALANCE = 5_000_000;
const HELD = 1_800_000;
/** What the key of each run has spent, in dollars: 30,000 micro-credits when charged. */
const SPENT = 0.01;
const later = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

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

/** OpenRouter's key routes, and the methods they were called with. */
const openRouter = () => {
  const calls: Array<string> = [];
  const fetch: NonNullable<Deps["fetch"]> = async (_url, init) => {
    const method = init?.method ?? "GET";
    calls.push(method);
    return method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ data: method === "GET" ? { usage: SPENT } : {} });
  };
  return { calls, fetch };
};

const jobs = (at: Date): KeyCtx & { calls: Array<string> } => {
  const router = openRouter();
  return { env: { APP_ENV: "production", ...ENV }, deps: { query: db!.ownRuns, transaction: db!.pg.transaction, now: () => at, fetch: router.fetch }, calls: router.calls };
};

/** A route of code-runs, as code-api calls it. */
const internal = async (user: Person, path: string, body: JsonObject, at = new Date(), router = openRouter()) => {
  const answer = await db!.call(user, "POST", `/internal/code-runs${path}`, body, { fetch: router.fetch, now: () => at },
    { env: ENV, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.data;
};

const paid = async (): Promise<Person> => {
  const user = await db!.person("PRO");
  await db!.pg.query(
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES ($1, $2, 'PURCHASE', $3, $3, 'lost-test', now())",
    [crypto.randomUUID(), user.id, BALANCE]);
  return user;
};

/** A run that reserved its credits `minutesAgo` and never reported an end. */
const running = async (user: Person, minutesAgo = 46, ownKey: string | null = null): Promise<{ id: string; session: string }> => {
  const [id, session] = [crypto.randomUUID(), crypto.randomUUID()];
  const at = later(-minutesAgo).toISOString();
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'running', now(), now())", [session, user.id]);
  await db!.pg.query(
    `INSERT INTO code_run_credits (run_id, session_id, user_id, model, amount_micro, status, managed_key_hash, own_key, created_at, updated_at, charge_rule)
     VALUES ($1, $2, $3, 'deepseek/deepseek-v4.1-flash-1017', $4, 'RESERVED', $5, $6, $7, $7, 2)`,
    [id, session, user.id, HELD, ownKey ? null : "hash", ownKey, at]);
  return { id, session };
};

const stateOf = async (id: string): Promise<Row> => (await db!.pg.query(
  "SELECT status, settled_micro::int AS charged, key_revoked, lost_free FROM code_run_credits WHERE run_id = $1", [id])).rows[0];
const costs = async (user: Person): Promise<Array<number>> =>
  (await db!.pg.query("SELECT cost_micro_credits::int AS cost FROM ai_usage WHERE user_id = $1 ORDER BY cost_micro_credits", [user.id])).rows.map((row) => Number(row.cost));
const left = (user: Person): Promise<bigint> => availableMicro(db!.pg.query, user.id);
type LostLine = { event: string; runId: string; kind: string; ordinalToday: number; spentMicro: string | null; containerMicro: string };
const lostLineOf = (text: string): LostLine => {
  const line: LostLine = JSON.parse(text);
  return line;
};
const lostLines = (t: TestContext) => {
  const logged = t.mock.method(console, "info", () => undefined);
  return (): Array<LostLine> => logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('"code_run_lost"')).map((line) => lostLineOf(line));
};

const FREE = { status: "SETTLED", charged: 0, key_revoked: true, lost_free: true };

test("a run whose runner died is free: the hold comes back, its key is turned off and deleted, and one line says what it cost us", SKIP, async (t) => {
  const user = await paid();
  const run = await running(user);
  const lines = lostLines(t);
  const job = jobs(new Date());
  await settleDueRuns(job);
  assert.deepEqual(await stateOf(run.id), FREE);
  assert.deepEqual(await costs(user), [0]);
  assert.equal(await left(user), BigInt(BALANCE));
  assert.deepEqual([job.calls[0], job.calls.at(-1)], ["PATCH", "DELETE"]);
  assert.deepEqual(lines().filter((line) => line.runId === run.id),
    [{ event: "code_run_lost", runId: run.id, kind: "runner_gone", ordinalToday: 1, spentMicro: "10000", containerMicro: "0" }]);
});

test("two lost runs a Korean day are free, the third is charged, and the next day is free again", SKIP, async () => {
  const user = await paid();
  const runs = [await running(user, 48), await running(user, 47), await running(user, 46)];
  await settleLeftRuns(jobs(new Date()), user.id);
  const states = await Promise.all(runs.map((run) => stateOf(run.id)));
  assert.deepEqual(states.filter((state) => state.lost_free === true).map((state) => Number(state.charged)), [0, 0]);
  assert.deepEqual(states.filter((state) => state.lost_free === false).map((state) => Number(state.charged)), [30_000]);
  assert.equal(await left(user), BigInt(BALANCE - 30_000));

  const next = await running(user, -24 * 60);
  await settleLeftRuns(jobs(later(24 * 60 + 46)), user.id);
  assert.deepEqual(await stateOf(next.id), FREE);
});

test("the hourly job and the next run meet: each lost run is settled once", SKIP, async (t) => {
  const user = await paid();
  const run = await running(user);
  const lines = lostLines(t);
  await Promise.all([settleDueRuns(jobs(new Date())), settleLeftRuns(jobs(new Date()), user.id), settleDueRuns(jobs(new Date()))]);
  assert.deepEqual(await costs(user), [0]);
  assert.equal(lines().filter((line) => line.runId === run.id).length, 1);
});

test("a run the person stopped is charged, also when its runner was gone", SKIP, async () => {
  const user = await paid();
  const run = await running(user);
  assert.deepEqual(await internal(user, "/lost", { sessionId: run.session, stopped: true }), { free: false, changes: false });
  await settleDueRuns(jobs(new Date()));
  assert.equal((await stateOf(run.id)).charged, 30_000);
});

test("a lost run that left changes to approve is charged, told once or often; one without is free at once", SKIP, async () => {
  const user = await paid();
  const kept = await running(user, 2);
  await internal(user, `/${kept.id}/changes`, { ready: true });
  await internal(user, `/${kept.id}/changes`, { ready: true });
  assert.deepEqual(await internal(user, "/lost", { sessionId: kept.session }), { free: false, changes: true });
  await settleDueRuns(jobs(later(60)));
  assert.equal((await stateOf(kept.id)).charged, 30_000);

  const bare = await running(user, 2);
  assert.deepEqual(await internal(user, "/lost", { sessionId: bare.session }), { free: true, changes: false });
  assert.deepEqual(await stateOf(bare.id), FREE);
  assert.deepEqual(await internal(user, "/lost", { sessionId: bare.session }), { free: true, changes: false });
});

test("only the run's own changes count, not those of an earlier run of the session", SKIP, async () => {
  const user = await paid();
  const earlier = await running(user, 30);
  await db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = 5, ended_at = now() WHERE run_id = $1", [earlier.id]);
  const lost = await running(user, 2);
  await db!.pg.query("UPDATE code_run_credits SET session_id = $2 WHERE run_id = $1", [lost.id, earlier.session]);
  await internal(user, `/${earlier.id}/changes`, { ready: true });
  assert.deepEqual(await internal(user, "/lost", { sessionId: earlier.session }), { free: true, changes: false });
});

test("a runner lost before the new run reserved anything says nothing of the run before it", SKIP, async () => {
  const user = await paid();
  const earlier = await running(user, 30);
  await internal(user, `/${earlier.id}/changes`, { ready: true });
  await db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = 5, ended_at = now() WHERE run_id = $1", [earlier.id]);
  assert.deepEqual(await internal(user, "/lost", { sessionId: earlier.session }), { free: false, changes: false });
  assert.equal((await stateOf(earlier.id)).charged, 5);

  // Found lost by the hourly job before the session asked: the answer is what the job decided.
  const found = await running(user);
  await settleDueRuns(jobs(new Date()));
  assert.deepEqual(await internal(user, "/lost", { sessionId: found.session }), { free: true, changes: false });
  const kept = await running(user);
  await internal(user, `/${kept.id}/changes`, { ready: true });
  await settleDueRuns(jobs(new Date()));
  assert.deepEqual(await internal(user, "/lost", { sessionId: kept.session }), { free: false, changes: true });
});

test("changes that turn out not to open make the lost run free, before or after it was charged", SKIP, async () => {
  const user = await paid();
  const before_ = await running(user, 2);
  await internal(user, `/${before_.id}/changes`, { ready: true });
  await internal(user, "/lost", { sessionId: before_.session });
  await internal(user, `/${before_.id}/changes`, { ready: false });
  assert.deepEqual(await stateOf(before_.id), FREE);

  const charged = await running(user);
  await internal(user, `/${charged.id}/changes`, { ready: true });
  await settleDueRuns(jobs(new Date()));
  assert.equal((await stateOf(charged.id)).charged, 30_000);
  await internal(user, `/${charged.id}/changes`, { ready: false });
  assert.equal((await stateOf(charged.id)).charged, 0);
  assert.equal(await left(user), BigInt(BALANCE));

  // A run that ended as it should keeps its charge.
  const ended = await running(user, 2);
  await internal(user, `/${ended.id}/changes`, { ready: true });
  await db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = 7, ended_at = now() WHERE run_id = $1", [ended.id]);
  await internal(user, `/${ended.id}/changes`, { ready: false });
  assert.equal((await stateOf(ended.id)).charged, 7);
});

const USAGE = { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

test("a lost container: free with its token counts kept, and it leaves the free blank runs alone", SKIP, async (t) => {
  const user = await paid();
  const run = await running(user, 2);
  const lines = lostLines(t);
  assert.deepEqual(await internal(user, `/${run.id}/settle`, { usage: USAGE, lost: true }), { runId: run.id, status: "SETTLED", chargedMicro: "0", lostFree: true });
  assert.equal((await db!.pg.query("SELECT input_tokens FROM ai_usage WHERE user_id = $1", [user.id])).rows[0].input_tokens, 1000);
  assert.ok(Number(lines().find((line) => line.runId === run.id)?.containerMicro) > 0);
  // The answer got lost and the runner asks again.
  assert.equal((await internal(user, `/${run.id}/settle`, { usage: USAGE, lost: true })).lostFree, true);
  for (let blank = 0; blank < 3; blank++) {
    const next = await running(user, 1);
    assert.equal((await internal(user, `/${next.id}/settle`, { usage: USAGE, waive: true })).chargedMicro, "0", "a free blank run");
  }
  const second = await running(user, 2);
  assert.equal((await internal(user, `/${second.id}/settle`, { usage: USAGE, lost: true })).lostFree, true);
});

test("a lost container with changes is charged, told at the stage or with the settle", SKIP, async () => {
  const user = await paid();
  const run = await running(user, 2);
  const answer = await internal(user, `/${run.id}/settle`, { usage: USAGE, lost: true, changes: true });
  assert.equal(answer.status, "ENDED");
  assert.equal(answer.lostFree, undefined);
});

test("on the person's own key the server time of a lost run is free too", SKIP, async () => {
  const user = await paid();
  const run = await running(user, 10, "ANTHROPIC");
  assert.equal((await internal(user, `/${run.id}/settle`, { usage: USAGE, lost: true })).lostFree, true);
  assert.deepEqual(await costs(user), [0]);
  assert.equal(await left(user), BigInt(BALANCE));
});
