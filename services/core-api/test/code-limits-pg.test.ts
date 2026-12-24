// The 5 hour and weekly limits of Code on a migrated Postgres (BILLING_PG_URL). Numbers are in shown credits, 6,000 micro each.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { monthKey } from "../src/billing/credits.ts";
import type { CoreEnv } from "../src/handler.ts";
import { availableMicro } from "../src/jobs/credits.ts";
import { asJsonObject } from "../src/json.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "code-limits-secret";
const HOUR = 3_600_000;
const NOW = Date.now();
const PRODUCT = "push.bot.credits.topup";
const MODEL = "deepseek/deepseek-v4.1-flash-1017";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const credits = (shown: number): number => shown * 6000;
const at = (hours: number): Date => new Date(NOW + hours * HOUR);

const person = async (plan = "PRO", balance = 100_000_000): Promise<Person> => {
  const user = await db!.person(plan);
  await db!.pg.query("INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', $2, $2, $3, now())", [user.id, balance, monthKey(new Date())]);
  return user;
};

const topup = async (user: Person, micro: number): Promise<void> => {
  const reference = `topup-${crypto.randomUUID()}`;
  await db!.pg.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES (gen_random_uuid(), $1, 'APP_STORE', $2, $3, 'CONSUMED')", [user.id, reference, PRODUCT]);
  await db!.pg.query(`INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at)
    SELECT gen_random_uuid(), $1, 'PURCHASE', $2::bigint, (SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1) + $2::bigint, $3, now()`, [user.id, micro, reference]);
};

const start = async (user: Person, hours: number, env: Partial<CoreEnv> = {}) => {
  const [runId, sessionId] = [crypto.randomUUID(), crypto.randomUUID()];
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'running', now(), now())", [sessionId, user.id]);
  const res = await db!.call(user, "POST", "/internal/code-runs", { runId, sessionId, model: MODEL, repoFullName: null }, { now: () => at(hours) },
    { env: { INTERNAL_API_SECRET: SECRET, IAP_BOT_PRODUCT_TOPUP: PRODUCT, ...env }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
  return { ...res, runId };
};

/** The charge of a run, as the hourly job writes it. */
const charged = (runId: string, micro: number) =>
  db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = $2 WHERE run_id = $1", [runId, micro]);
const run = async (user: Person, hours: number, micro: number): Promise<void> => {
  const started = await start(user, hours);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await charged(started.runId, micro);
};
const limits = async (user: Person, hours: number, env: Partial<CoreEnv> = {}) => {
  const { data } = await db!.call(user, "GET", "/me/code-limits", undefined, { now: () => at(hours) }, { env: { IAP_BOT_PRODUCT_TOPUP: PRODUCT, ...env } });
  const list = Array.isArray(data.limits) ? data.limits.map(asJsonObject) : [];
  return {
    data, purchased: data.purchasedMicroCredits, blocked: data.blocked === null ? null : asJsonObject(data.blocked),
    used: Object.fromEntries(list.map((one) => [String(one.limit), one.usedPercent])),
    ends: Object.fromEntries(list.map((one) => [String(one.limit), one.endsAt])),
  };
};
const iso = (hours: number): number => at(hours).getTime();
const time = (value: unknown): number => new Date(String(value)).getTime();

test("a PRO window opens with the first run, refuses at 500 credits, and the next run after 5 hours opens a new one", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  assert.deepEqual((await limits(user, 0)).data, { limits: [{ limit: "FIVE_HOURS", usedPercent: 0, endsAt: null }, { limit: "WEEK", usedPercent: 0, endsAt: null }], purchasedMicroCredits: 0, blocked: null, ownKey: null, codeEnabled: false });
  await run(user, 0, credits(300));
  // One micro below the limit still starts, and its use above the limit counts.
  await run(user, 2, credits(200) - 1);
  const almost = await limits(user, 3);
  assert.deepEqual([almost.used, almost.blocked], [{ FIVE_HOURS: 99, WEEK: 33 }, null]);
  await run(user, 3, credits(100));
  const full = await limits(user, 4);
  assert.equal(full.used.FIVE_HOURS, 100);
  assert.deepEqual([full.blocked?.limit, full.blocked?.reason, time(full.blocked?.opensAt)], ["FIVE_HOURS", "USED", iso(5)]);
  const refused = await start(user, 4.9);
  assert.equal(refused.status, 429);
  assert.equal(refused.error?.code, "CODE_LIMIT_REACHED");
  assert.deepEqual(refused.error?.details, full.blocked);
  const open = await start(user, 5);
  assert.equal(open.status, 201);
  assert.equal(open.data.purchasedCredits, false);
  await charged(open.runId, credits(60));
  const next = await limits(user, 6);
  assert.deepEqual(next.used, { FIVE_HOURS: 12, WEEK: 43 });
  assert.deepEqual([time(next.ends.FIVE_HOURS), time(next.ends.WEEK)], [iso(10), iso(7 * 24)]);
});

test("the week counts over many 5 hour windows, and the later end is the one that is named", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  for (const day of [0, 24, 48]) {await run(user, day, credits(500));}
  const both = await start(user, 49);
  assert.deepEqual([both.status, both.error?.details.limit, time(both.error?.details.opensAt)], [429, "WEEK", iso(7 * 24)]);
  assert.equal((await start(user, 7 * 24)).status, 201);
});

test("ULTRA has no 5 hour limit, FREE has none", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person("ULTRA");
  await run(user, 0, credits(3000));
  const state = await limits(user, 1);
  assert.deepEqual(state.used, { WEEK: 50 });
  await run(user, 1, credits(3000));
  assert.equal((await start(user, 2)).error?.details.limit, "WEEK");
  assert.deepEqual((await limits(await db!.person("FREE"), 0)).data.limits, []);
});

test("a run that is going counts with at most 100 credits, so PRO runs go side by side until the limit is near", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  const first = await start(user, 0);
  // The hold on the month's credits stays whole.
  assert.equal(first.data.reservedMicro, String(credits(2000)));
  assert.equal((await start(user, 0)).status, 201);
  await charged(first.runId, credits(350));
  assert.equal((await limits(user, 0.1)).blocked, null);
  // 350 used and two going: 550 of 500.
  assert.equal((await start(user, 0.1)).status, 201);
  assert.deepEqual((await start(user, 0.1)).error?.details, { limit: "FIVE_HOURS", reason: "RUNNING", opensAt: null, keySource: "CREDITS" });
  assert.equal((await limits(user, 0.1, { CODE_RUNNING_CREDITS: "50" })).blocked, null);
  assert.equal((await limits(user, 0.1, { CODE_RUNNING_CREDITS: "x" })).blocked?.reason, "RUNNING");
});

test("two runs at the same moment near the limit: the first counts, so one starts", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  await run(user, 0, credits(400));
  const both = await Promise.all([start(user, 0), start(user, 0)]);
  assert.equal(both.reduce((sum, one) => sum + one.status, 0), 201 + 429);
  const refused = both.find((one) => one.status === 429);
  assert.deepEqual(refused?.error?.details, { limit: "FIVE_HOURS", reason: "RUNNING", opensAt: null, keySource: "CREDITS" });
  const { runId } = both.find((one) => one.status === 201)!;
  // Ended, not charged yet: its known cost counts, not the hold.
  await db!.pg.query("UPDATE code_run_credits SET ended_at = now(), amount_micro = 1200000, table_micro = 100000, container_micro = 0 WHERE run_id = $1", [runId]);
  const state = await limits(user, 0.1);
  assert.deepEqual([state.used.FIVE_HOURS, state.blocked], [90, null]);
});

test("a run that never started and a free blank run count for nothing and open no window", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  const released = await start(user, 0);
  await db!.pg.query("UPDATE code_run_credits SET status = 'RELEASED' WHERE run_id = $1", [released.runId]);
  await run(user, 1, 0);
  assert.equal((await limits(user, 2)).ends.FIVE_HOURS, null);
  await run(user, 2, credits(1));
  assert.equal(time((await limits(user, 2)).ends.FIVE_HOURS), iso(7));
});

test("past the limit a run takes purchased credits only, says so, and they are really gone", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  await topup(user, credits(100));
  await run(user, 0, credits(500));
  const state = await limits(user, 1);
  assert.deepEqual([state.used.FIVE_HOURS, state.purchased, state.blocked], [100, credits(100), null]);
  const first = await start(user, 1);
  assert.deepEqual([first.status, first.data.purchasedCredits, first.data.reservedMicro], [201, true, String(credits(100))]);
  await charged(first.runId, credits(70));
  // The plan credits are far from used up, yet 70 of the 100 purchased ones are spent.
  const later = await limits(user, 2);
  assert.deepEqual([later.purchased, later.used.WEEK], [credits(30), 33]);
  const second = await start(user, 2);
  assert.equal(second.data.reservedMicro, String(credits(30)));
  await charged(second.runId, credits(30));
  assert.equal((await start(user, 3)).error?.details.reason, "USED");
  assert.equal((await db!.call(user, "GET", "/billing", undefined, {}, { env: { IAP_BOT_PRODUCT_TOPUP: PRODUCT } })).data.topupMicroCredits, 0);
});

test("purchased credits stay untouched while another run only holds the limit", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  await topup(user, credits(100));
  await run(user, 0, credits(400));
  assert.equal((await start(user, 0)).status, 201);
  assert.equal((await limits(user, 0)).blocked?.reason, "RUNNING");
  assert.equal((await start(user, 0)).error?.details.reason, "RUNNING");
});

test("CODE_LIMITS replaces the numbers; a broken value keeps those in the code", { skip: URL_ ? false : SKIP }, async (t) => {
  const user = await person();
  await run(user, 0, credits(250));
  const own = JSON.stringify({ PUSH: { PRO: { WEEK: 1000 }, ULTRA: { WEEK: 1 } } });
  assert.deepEqual((await limits(user, 1, { CODE_LIMITS: own })).used, { WEEK: 25 });
  const errors = t.mock.method(console, "error", () => undefined);
  for (const bad of ["{", "{}", JSON.stringify({ PUSH: { PRO: { WEEK: -1 } } })]) {
    assert.equal(Object.keys((await limits(user, 1, { CODE_LIMITS: bad })).used).length, 2);
  }
  assert.equal(errors.mock.callCount(), 3);
});

const withTerms = async (plan: string, terms: string): Promise<Person> => {
  const user = await person(plan);
  await db!.pg.query("UPDATE user_consents SET terms_version = $2 WHERE user_id = $1", [user.id, terms]);
  return user;
};
const enabled = async (user: Person, env: Partial<CoreEnv>) => {
  const { status, data } = await db!.call(user, "GET", "/me/code-limits", undefined, {}, { env });
  return [status, data.codeEnabled];
};

test("codeEnabled is false exactly when opening a Code session is refused with CODE_UNAVAILABLE, on any plan", { skip: URL_ ? false : SKIP }, async () => {
  const off: Partial<CoreEnv> = { APP_ENV: "production" };
  const noKey: Partial<CoreEnv> = { APP_ENV: "production", CODE_ENABLED: "true" };
  const on: Partial<CoreEnv> = { ...noKey, OPENROUTER_PROVISIONING_KEY: "made-up" };
  /** The code of the answer to the approval card that opens a Code session. */
  const open = async (user: Person, env = on): Promise<string | undefined> => {
    const [conversationId, approvalId] = [crypto.randomUUID(), crypto.randomUUID()];
    await db!.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'Code')", [conversationId, user.id]);
    await db!.pg.query(
      `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options, tool_args)
       VALUES ($1, $2, 'TOOL_ACTION', $1, 'h', 'PENDING', $3, 'Code', '[{"id":"start_code","label":"Code"}]'::jsonb, '{}'::jsonb)`,
      [approvalId, user.id, conversationId]);
    return (await db!.call(user, "POST", `/conversations/${conversationId}/approvals/${approvalId}`, { optionId: "start_code" }, {}, { env })).error?.code;
  };
  const [agreed, old] = [await withTerms("PRO", "1.4"), await withTerms("PRO", "1.3")];
  assert.deepEqual(await enabled(agreed, off), [200, false]);
  assert.deepEqual(await enabled(agreed, on), [200, true]);
  assert.notEqual(await open(agreed), "CODE_UNAVAILABLE");
  for (const env of [noKey, { ...noKey, OPENROUTER_PROVISIONING_KEY: "  " }]) {
    assert.deepEqual(await enabled(agreed, env), [200, false]);
    assert.equal(await open(agreed, env), "CODE_UNAVAILABLE");
  }
  assert.deepEqual(await enabled(old, on), [200, false]);
  assert.equal(await open(old), "CODE_UNAVAILABLE");
  assert.deepEqual(await enabled(await withTerms("FREE", "1.4"), on), [200, true]);
  assert.deepEqual(await enabled(await withTerms("FREE", "1.3"), on), [200, false]);
});

const settle = async (user: Person, runId: string, over: { waive?: boolean; providerRefused?: boolean }, input = 0) => {
  const usage = { input, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  // Ten minutes after the start, so there is container time to charge.
  const res = await db!.call(user, "POST", `/internal/code-runs/${runId}/settle`, { usage, ...over }, { now: () => at(0.17) },
    { env: { INTERNAL_API_SECRET: SECRET }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.data;
};
const runRow = async (runId: string) => (await db!.pg.query("SELECT status, settled_micro::int AS settled, container_micro::int AS container FROM code_run_credits WHERE run_id = $1", [runId])).rows[0];
const free = async (user: Person) => String(await availableMicro(db!.pg.query, user.id));

test("a run the provider refused is free every time, gives the whole hold back and uses no free blank run", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  for (let nth = 1; nth <= 4; nth += 1) {
    const before = await free(user);
    const { runId } = await start(user, 0);
    assert.notEqual(await free(user), before);
    assert.equal((await settle(user, runId, { providerRefused: true })).chargedMicro, "0");
    assert.deepEqual(await runRow(runId), { status: "SETTLED", settled: 0, container: 0 });
    assert.equal(await free(user), before);
  }
  const before = await free(user);
  for (let nth = 1; nth <= 3; nth += 1) {
    const { runId } = await start(user, 0);
    await settle(user, runId, { waive: true });
    assert.deepEqual(await runRow(runId), { status: "SETTLED", settled: 0, container: 0 });
  }
  assert.equal(await free(user), before);
  const { runId } = await start(user, 0);
  await settle(user, runId, { waive: true });
  assert.ok(Number((await runRow(runId)).container) > 0, "the 4th blank run is charged");
});

test("providerRefused is ignored for a run with tokens and for a run on the user's own key", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  const counted = await start(user, 0);
  assert.equal((await settle(user, counted.runId, { providerRefused: true }, 1000)).status, "ENDED");
  assert.ok(Number((await runRow(counted.runId)).container) > 0);

  const own = await start(user, 0);
  await db!.pg.query("UPDATE code_run_credits SET own_key = 'ANTHROPIC' WHERE run_id = $1", [own.runId]);
  await settle(user, own.runId, { providerRefused: true });
  const row = await runRow(own.runId);
  assert.equal(row.status, "SETTLED");
  assert.ok(Number(row.settled) > 0 && Number(row.container) > 0, "server time is charged");
});
