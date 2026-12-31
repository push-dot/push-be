// A send into a bot's thread on a migrated Postgres (BILLING_PG_URL): how many round trips a warm one takes, that the
// checks which now run together still refuse in the order they ran one by one, and that a refused send writes nothing.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query, Transaction } from "../src/db.ts";
import type { JsonObject } from "../src/json.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg, Person } from '../test-support/bots-pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

/** Statements a fake answers for this send only: the provider block and the queue depth are one row for every test file. */
type Faults = { blocked?: boolean; crowded?: boolean };
const BLOCK = "FROM provider_blocks";
const DEPTH = "SELECT count(*)::int AS n FROM ai_jobs WHERE queue = $1";

/** The dependencies of one send, with every statement and every wait for the database counted. */
const counted = (faults: Faults) => {
  const sqls: Array<string> = [];
  let inFlight = 0;
  let waits = 0;
  const run = (query: Query): Query => async (sql, params) => {
    sqls.push(sql);
    if (inFlight === 0) {waits += 1;}
    inFlight += 1;
    try {
      if (faults.blocked && sql.includes(BLOCK)) {return { rows: [{ cause: "test" }], rowCount: 1 };}
      if (faults.crowded && sql.startsWith(DEPTH)) {return { rows: [{ n: 100_000 }], rowCount: 1 };}
      return await query(sql, params);
    } finally {
      inFlight -= 1;
    }
  };
  const transaction: Transaction = (work) => db!.pg.transaction!((tx) => work(run(tx)));
  return { sqls, waits: () => waits, deps: { query: run(db!.pg.query), transaction, now: () => new Date() } };
};

const send = async (user: Person, bot: string, body: JsonObject, faults: Faults = {}, key: string = crypto.randomUUID()) => {
  const env: CoreEnv = { APP_ENV: "development", DEV_AUTH_TOKEN: "dev", DEV_USER_ID: user.id, QUEUE_BACKEND: "redis" };
  const run = counted(faults);
  const res = await handle(new Request(`https://core.example/api/v1/bots/${bot}/messages/stream`, {
    method: "POST",
    headers: { authorization: "Bearer dev", "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  }), env, run.deps);
  const json: { error?: { code: string }; data?: { id: string } } = await res.json();
  return { status: res.status, code: json.error?.code, job: json.data?.id, ...run };
};

const written = async (user: Person) => {
  const [row] = (await db!.pg.query(
    "SELECT (SELECT count(*)::int FROM ai_jobs WHERE user_id = $1::uuid) AS jobs, "
    + "(SELECT count(*)::int FROM messages WHERE user_id = $1::uuid) AS messages, "
    + "(SELECT count(*)::int FROM conversations WHERE user_id = $1::uuid) AS threads", [user.id])).rows;
  return [row.jobs, row.messages, row.threads];
};

test("a warm send takes few round trips and writes the thread only once", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  assert.equal((await send(user, "push", { text: "하나" })).status, 202);
  const logged = t.mock.method(console, "info", () => {});
  const warm = await send(user, "push", { text: "둘" });
  const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('"send.steps"'));
  logged.mock.restore();
  assert.equal(lines.length, 1);
  const { event, jobId, ...times } = JSON.parse(lines[0]);
  assert.deepEqual([event, jobId], ["send.steps", warm.job]);
  assert.deepEqual(Object.keys(times).sort(), ["bot", "consent", "depth", "message", "reserve", "thread", "total"]);
  assert.ok(Object.values(times).every((ms) => Number.isInteger(ms)));
  assert.equal(warm.status, 202);
  t.diagnostic(`statements ${warm.sqls.length}, waits ${warm.waits()}`);
  // On the 31st (UTC) the credit month is looked up with one statement more (src/billing/credits.ts).
  const most = new Date().getUTCDate() === 31 ? 19 : 18;
  assert.ok(warm.sqls.length <= most, `${warm.sqls.length} statements`);
  assert.ok(warm.waits() <= 15, `${warm.waits()} waits`);
  assert.ok(!warm.sqls.some((sql) => sql.startsWith("INSERT INTO conversations")));
  assert.ok(!warm.sqls.some((sql) => sql.startsWith("SELECT conversation_id, payload")), "the key was new");
  assert.deepEqual(await written(user), [2, 2, 1]);
});

test("of the bot, consent and access mode checks the same one refuses as when they ran in turn", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const consenting = await db.person("PRO");
  const refusing = await db.person("PRO", false);
  const gone = crypto.randomUUID();
  const cases = [
    { pair: "bot and consent", sent: await send(refusing, gone, { text: "안녕" }), want: [404, "NOT_FOUND"] },
    { pair: "bot and access mode", sent: await send(consenting, gone, { text: "안녕", accessMode: "NO" }), want: [404, "NOT_FOUND"] },
    { pair: "bot and body", sent: await send(consenting, gone, { text: "" }), want: [404, "NOT_FOUND"] },
    { pair: "consent and access mode", sent: await send(refusing, "push", { text: "안녕", accessMode: "NO" }), want: [403, "CONSENT_REQUIRED"] },
    { pair: "consent and body", sent: await send(refusing, "push", { text: "" }), want: [403, "CONSENT_REQUIRED"] },
  ];
  for (const { pair, sent, want } of cases) {
    assert.deepEqual([sent.status, sent.code], want, pair);
  }
  assert.deepEqual(await written(consenting), [0, 0, 0]);
  assert.deepEqual(await written(refusing), [0, 0, 0]);
});

test("of the queue depth, request key and provider block the answers are as before", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = crypto.randomUUID();
  const first = await send(user, "push", { text: "하나" }, {}, key);
  assert.equal(first.status, 202);

  // Depth and block: the depth never refuses, the block does, and nothing is written.
  const blocked = await send(user, "push", { text: "둘" }, { blocked: true, crowded: true });
  assert.deepEqual([blocked.status, blocked.code], [503, "NEEDS_PERSON"]);
  // Key and block: a repeat of a send that was taken is answered with its job, blocked or not.
  const again = await send(user, "push", { text: "하나" }, { blocked: true }, key);
  assert.deepEqual([again.status, again.job], [202, first.job]);
  const other = await send(user, "push", { text: "셋" }, { blocked: true }, key);
  assert.deepEqual([other.status, other.code], [409, "IDEMPOTENCY_CONFLICT"]);
  // Depth and key: the same job again.
  const crowded = await send(user, "push", { text: "하나" }, { crowded: true }, key);
  assert.deepEqual([crowded.status, crowded.job], [202, first.job]);
  assert.deepEqual(await written(user), [1, 1, 1]);
});
