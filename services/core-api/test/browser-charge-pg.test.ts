// Cloud browser time of Bot and chat on a migrated Postgres (BILLING_PG_URL): list price x 1, one row per browser.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { CoreEnv } from "../src/handler.ts";
import { availableMicro } from "../src/jobs/credits.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "code-limits-secret";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const person = async (balance: number): Promise<Person> => {
  const user = await db!.person("PRO");
  await db!.pg.query("INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', $2, $2, 'plan-credits', now())", [user.id, balance]);
  return user;
};
/** A running turn of the user that holds `held`. */
const turn = async (user: Person, held: number): Promise<string> => {
  const job = crypto.randomUUID();
  await db!.pg.query("INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload) VALUES ($1, 'chat', 'ai', $2, 'RUNNING', 3, '{}')", [job, user.id]);
  await db!.pg.query("INSERT INTO credit_reservations (job_id, user_id, amount_micro, status) VALUES ($1, $2, $3, 'RESERVED')", [job, user.id, held]);
  return job;
};
const report = (user: Person, body: { id?: string; ms?: number; jobId?: string | null }, env: Partial<CoreEnv> = {}) =>
  db!.call(user, "POST", "/internal/browser/usage", body, {},
    { env: { INTERNAL_API_SECRET: SECRET, ...env }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
const rows = async (user: Person) =>
  (await db!.pg.query("SELECT provider, model, source, status, job_id, cost_micro_credits::int AS cost FROM ai_usage WHERE user_id = $1 ORDER BY created_at", [user.id])).rows;
const left = async (user: Person): Promise<number> =>
  Number(await availableMicro((sql, params) => db!.pg.query(sql, params), user.id));

test("a browser of 12.3 seconds costs 13 x 25 micro-credits, in one row of its own kind", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person(1_000_000);
  const jobId = await turn(user, 250_000);
  const id = crypto.randomUUID();
  const first = await report(user, { id, ms: 4000, jobId });
  assert.deepEqual([first.status, first.data.creditsLeft], [200, true]);
  await report(user, { id, ms: 12_300, jobId });
  // The same report again, and an older one that comes late.
  await report(user, { id, ms: 12_300, jobId });
  await report(user, { id, ms: 4000, jobId: null });
  assert.deepEqual(await rows(user), [{ provider: "CLOUDFLARE", model: "browser", source: "browser", status: "SETTLED", job_id: jobId, cost: 325 }]);
  assert.equal(await left(user), 1_000_000 - 250_000 - 325);
});

test("an hour costs the list price, and a setting changes it", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person(10_000_000);
  await report(user, { id: crypto.randomUUID(), ms: 3_600_000, jobId: null });
  await report(user, { id: crypto.randomUUID(), ms: 3_600_000, jobId: null }, { BROWSER_MICRO_PER_HOUR: "180000" });
  await report(user, { id: crypto.randomUUID(), ms: 3_600_000, jobId: null }, { BROWSER_MICRO_PER_HOUR: "a lot" });
  assert.deepEqual((await rows(user)).map((row) => row.cost), [90_000, 180_000, 90_000]);
});

test("the hold of the turn pays for its browser; at the end of the credits it says so and takes no more than is left", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person(1000);
  const jobId = await turn(user, 1000);
  const id = crypto.randomUUID();
  assert.equal((await report(user, { id, ms: 20_000, jobId })).data.creditsLeft, true);
  assert.equal((await report(user, { id, ms: 60_000, jobId })).data.creditsLeft, false);
  assert.deepEqual((await rows(user)).map((row) => row.cost), [1000]);
  // Without that hold nothing is left for another browser.
  assert.equal((await report(user, { id: crypto.randomUUID(), ms: 5000, jobId: null })).data.creditsLeft, false);
  assert.equal((await rows(user)).length, 1);
});

test("two reports at the same moment are one charge, and another user's row or turn is not touched", { skip: URL_ ? false : SKIP }, async () => {
  const [user, other] = [await person(1_000_000), await person(1_000_000)];
  const id = crypto.randomUUID();
  await Promise.all([report(user, { id, ms: 9000, jobId: null }), report(user, { id, ms: 10_000, jobId: null })]);
  assert.deepEqual((await rows(user)).map((row) => row.cost), [250]);
  await report(other, { id, ms: 99_000, jobId: await turn(user, 1000) });
  assert.deepEqual([(await rows(user)).map((row) => row.cost), (await rows(other)).length], [[250], 0]);
});

test("a report needs an id and a time, and comes from inside only", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person(1000);
  for (const body of [{ ms: 1000 }, { id: "x", ms: 1000 }, { id: crypto.randomUUID() }, { id: crypto.randomUUID(), ms: 0 }, { id: crypto.randomUUID(), ms: 1e12 }]) {
    assert.equal((await report(user, body)).status, 400);
  }
  assert.notEqual((await db!.call(user, "POST", "/internal/browser/usage", { id: crypto.randomUUID(), ms: 1000 })).status, 200);
});
