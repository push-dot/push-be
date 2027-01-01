// The user's own API key for Code on a migrated Postgres (BILLING_PG_URL). The companies are fakes; no real key exists here.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { monthKey } from "../src/billing/credits.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { asJsonObject } from "../src/json.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "internal-test-secret";
const PRODUCT = "push.bot.credits.topup";
const SONNET = "anthropic/claude-sonnet-5-5";
const LUNA = "openai/gpt-6-luna";
/** A marked key: nothing outside the sealed row and the one internal answer may hold it. */
const MARK = "PLANTEDMARK0123456789abcdef";
const KEY = `sk-ant-api03-${MARK}-x7Qa`;
const OPENAI_KEY = `sk-proj-${MARK}-b2Zz`;
const ENV: Partial<CoreEnv> = {
  OWN_CODE_KEYS_ENABLED: "true", INTERNAL_API_SECRET: SECRET, IAP_BOT_PRODUCT_TOPUP: PRODUCT,
  VAULT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"), CODE_HMAC_SECRET: "code-test-secret",
};

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

interface Seen { url: string; headers: Headers }
const company = (status: number, seen: Array<Seen> = []): typeof fetch => async (input, init) => {
  seen.push({ url: String(input), headers: new Headers(init?.headers) });
  return new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }), { status });
};
const offline: typeof fetch = async () => { throw new Error(`connect failed for ${KEY}`); };

const person = async (plan = "PRO", terms = "1.4", balance = 100_000_000): Promise<Person> => {
  const user = await db!.person(plan);
  await db!.pg.query("UPDATE user_consents SET terms_version = $2 WHERE user_id = $1", [user.id, terms]);
  // This month's grant row, so a start writes no other credits.
  await db!.pg.query("INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES (gen_random_uuid(), $1, 'PURCHASE', $2, $2, $3, now())", [user.id, balance, monthKey(new Date())]);
  return user;
};
const call = (user: Person, method: string, path: string, body?: unknown, extra: Partial<Deps> = {}, env: Partial<CoreEnv> = {}) =>
  db!.call(user, method, path, body, { fetch: company(200), ...extra }, { env: { ...ENV, ...env } });
const inside = (user: Person, path: string, body: unknown = {}, extra: Partial<Deps> = {}, env: Partial<CoreEnv> = {}) =>
  db!.call(user, "POST", path, body, { fetch: company(200), ...extra }, { env: { ...ENV, ...env }, headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id } });
const agree = (user: Person, service = "anthropic") => call(user, "PUT", `/me/consents/connections/${service}`, { version: "1.0", language: "ko" });
const save = (user: Person, name = "ANTHROPIC", key = KEY, extra: Partial<Deps> = {}, env: Partial<CoreEnv> = {}) => call(user, "PUT", `/me/code-keys/${name}`, { key }, extra, env);
const withKey = async (user: Person): Promise<Person> => {
  assert.equal((await agree(user)).status, 200);
  assert.equal((await save(user)).status, 200);
  return user;
};
const session = async (user: Person): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query("INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', 'running', now(), now())", [id, user.id]);
  return id;
};
const start = async (user: Person, { ownKey = true, model = SONNET, at = new Date(), env = {} }: { ownKey?: boolean; model?: string; at?: Date; env?: Partial<CoreEnv> } = {}) => {
  const [runId, sessionId] = [crypto.randomUUID(), await session(user)];
  const res = await inside(user, "/internal/code-runs", { runId, sessionId, model, repoFullName: null, ownKey, instance: "standard-1" }, { now: () => at }, env);
  return { ...res, runId, sessionId };
};
const settle = (user: Person, runId: string, at: Date, extra: { keyRefused?: boolean } = {}) => inside(user, `/internal/code-runs/${runId}/settle`,
  { usage: { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, instance: "standard-1", ...extra }, { now: () => at });
const later = (from: Date, minutes: number): Date => new Date(from.getTime() + minutes * 60_000);
const row = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows[0];

test("saving asks for the switch, the plan, terms 1.4 and both agreements, each with its own code", { skip: URL_ ? false : SKIP }, async () => {
  const seen: Array<Seen> = [];
  const never = { fetch: company(200, seen) };
  const code = async (user: Person, env: Partial<CoreEnv> = {}) => {
    const res = await save(user, "ANTHROPIC", KEY, never, env);
    return [res.status, res.error?.code];
  };
  const user = await person();
  assert.deepEqual(await code(user, { OWN_CODE_KEYS_ENABLED: undefined }), [403, "FEATURE_DISABLED"]);
  assert.deepEqual(await code(await person("FREE")), [403, "PLAN_REQUIRED"]);
  // The switch alone is not enough: this user still has the terms that do not offer own keys.
  const before = await person("PRO", "1.3");
  assert.deepEqual(await code(before), [403, "TERMS_UPDATE_REQUIRED"]);
  assert.equal((await agree(before)).error?.code, "TERMS_UPDATE_REQUIRED");
  const list = await call(before, "GET", "/me/code-keys");
  assert.deepEqual([list.data.available, list.data.reason], [false, "TERMS_UPDATE_REQUIRED"]);
  const refused = await save(user, "ANTHROPIC", KEY, never);
  assert.deepEqual([refused.error?.code, refused.error?.details], ["CONNECTION_CONSENT_REQUIRED", { service: "anthropic", version: "1.0" }]);
  await agree(user);
  await db!.pg.query("UPDATE user_consents SET ai_transfer_at = NULL, ai_transfer_version = NULL WHERE user_id = $1", [user.id]);
  assert.deepEqual(await code(user), [403, "CONSENT_REQUIRED"]);
  assert.deepEqual(seen, [], "the company was asked before all of it was there");
  assert.equal((await row("SELECT count(*)::int AS n FROM code_api_keys WHERE user_id = $1", [user.id])).n, 0);
});

test("a key is checked with the model list, sealed, and shown only by its last 4 characters", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  await agree(user);
  const seen: Array<Seen> = [];
  const saved = await save(user, "ANTHROPIC", KEY, { fetch: company(200, seen) });
  assert.deepEqual([saved.status, saved.data.company, saved.data.last4, saved.data.status], [200, "ANTHROPIC", "x7Qa", "OK"]);
  assert.deepEqual(seen.map((one) => [one.url, one.headers.get("x-api-key")]), [["https://api.anthropic.com/v1/models", KEY]]);
  const list = await call(user, "GET", "/me/code-keys");
  assert.equal(list.data.available, true);
  assert.deepEqual(list.data.companies, [
    { company: "ANTHROPIC", models: ["anthropic/claude-haiku-5-5", SONNET], defaultModel: SONNET, consentRequired: false, consentVersion: "1.0" },
    { company: "OPENAI", models: [LUNA], defaultModel: LUNA, consentRequired: true, consentVersion: "1.0" },
  ]);
  // 30 minutes of standard-1 are 37,008 micro-credits, of standard-2 64,512.
  assert.equal(list.data.serverCreditsPer30Min, 7);
  assert.equal((await call(user, "GET", "/me/code-keys", undefined, {}, { CODE_INSTANCE: "standard-2" })).data.serverCreditsPer30Min, 11);
  assert.equal(JSON.stringify([saved.body, list.body]).includes(MARK), false);
  const raw = await row("SELECT position(convert_to($2, 'UTF8') IN ciphertext) AS at, code_api_keys::text AS all FROM code_api_keys WHERE user_id = $1", [user.id, MARK]);
  assert.equal(raw.at, 0);
  assert.equal(String(raw.all).includes(MARK), false);
});

test("a refused key, no answer, a wrong shape and too many tries change nothing", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const old = await row("SELECT last4, saved_at FROM code_api_keys WHERE user_id = $1", [user.id]);
  const code = async (key: string, http: typeof fetch) => {
    const res = await save(user, "ANTHROPIC", key, { fetch: http });
    assert.equal(JSON.stringify(res.body).includes(MARK), false);
    return [res.status, res.error?.code];
  };
  const other = `sk-ant-api03-${MARK}-new1`;
  assert.deepEqual(await code(other, company(401)), [422, "CODE_KEY_INVALID"]);
  assert.deepEqual(await code(other, company(403)), [403, "CODE_KEY_NOT_ALLOWED"]);
  assert.deepEqual(await code(other, company(500)), [502, "CODE_KEY_CHECK_FAILED"]);
  assert.deepEqual(await code(other, company(302)), [502, "CODE_KEY_CHECK_FAILED"]);
  assert.deepEqual(await code(other, offline), [502, "CODE_KEY_CHECK_FAILED"]);
  // A subscription login, an admin key, a key of another company, a key with a line break.
  for (const key of [`sk-ant-oat01-${MARK}`, `sk-ant-admin01-${MARK}`, OPENAI_KEY, `${KEY}\nx: y`, "short"]) {
    assert.deepEqual(await code(key, company(200)), [400, "VALIDATION_ERROR"]);
  }
  assert.deepEqual(await row("SELECT last4, saved_at FROM code_api_keys WHERE user_id = $1", [user.id]), old);
  const tries = await person();
  await agree(tries);
  const at = { fetch: company(401), now: () => new Date("2026-12-23T05:10:00Z") };
  const answers: Array<string | undefined> = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await db!.call(tries, "PUT", "/me/code-keys/ANTHROPIC", { key: KEY }, at, { env: ENV, realLimits: true });
    answers.push(res.error?.code);
  }
  assert.deepEqual(answers, [...Array.from({ length: 5 }, () => "CODE_KEY_INVALID"), "RATE_LIMITED"]);
});

test("an own-key run holds and pays the container only, and never gets a key of ours", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const begun = new Date();
  const run = await start(user, { at: begun });
  assert.deepEqual([run.status, run.data.reservedMicro], [201, "37008"]);
  const ours: Array<Seen> = [];
  const issued = await inside(user, `/internal/code-runs/${run.runId}/key`, {}, { fetch: company(200, ours) }, { OPENROUTER_PROVISIONING_KEY: "prov" });
  assert.deepEqual([issued.status, issued.error?.code, ours.length], [409, "CONFLICT", 0]);
  const key = await inside(user, `/internal/code-runs/${run.runId}/own-key`);
  assert.deepEqual([key.status, key.data.key], [200, KEY]);
  // Ten minutes: 600 s x 2056 / 100 = 12,336, x 1. The model tokens cost no credits.
  const settled = await settle(user, run.runId, later(begun, 10));
  assert.deepEqual([settled.data.status, settled.data.chargedMicro], ["SETTLED", "12336"]);
  assert.deepEqual(await row("SELECT provider, model, source, status, input_tokens, cost_micro_credits::int AS cost FROM ai_usage WHERE user_id = $1", [user.id]),
    { provider: "ANTHROPIC", model: SONNET, source: "code_run", status: "SETTLED", input_tokens: 1000, cost: 12_336 });
  const window = `from=${later(begun, -1440).toISOString()}&to=${later(begun, 1440).toISOString()}`;
  const told = await call(user, "GET", `/ai/usage/summary?bucket=day&${window}`);
  const buckets: unknown = told.data.buckets;
  assert.ok(Array.isArray(buckets));
  assert.deepEqual(buckets.flatMap((bucket: unknown) => asJsonObject(bucket)?.models),
    [{ model: SONNET, inputTokens: 1000, outputTokens: 100, settledMicroCredits: 12_336, managed: false }]);
  assert.equal((await settle(user, run.runId, later(begun, 20))).data.chargedMicro, "12336", "charged once");
  assert.equal((await inside(user, `/internal/code-runs/${run.runId}/own-key`)).error?.code, "RUN_NOT_RESERVED");
});

test("a run start is refused without a key, with a refused one, with a model of credits only, with old terms and without credits", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  const code = async (who: Person, options: Parameters<typeof start>[1] = {}) => {
    const res = await start(who, options);
    return [res.status, res.error?.code];
  };
  assert.deepEqual(await code(user), [409, "CODE_KEY_REQUIRED"]);
  await withKey(user);
  assert.deepEqual(await code(user, { model: LUNA }), [409, "CODE_KEY_REQUIRED"]);
  assert.deepEqual(await code(user, { model: "deepseek/deepseek-v4.1-flash-1017" }), [403, "MODEL_NOT_ALLOWED"]);
  assert.deepEqual(await code(user, { env: { OWN_CODE_KEYS_ENABLED: "false" } }), [403, "FEATURE_DISABLED"]);
  await db!.pg.query("UPDATE user_consents SET terms_version = '1.3' WHERE user_id = $1", [user.id]);
  assert.deepEqual(await code(user), [403, "TERMS_UPDATE_REQUIRED"]);
  await db!.pg.query("UPDATE user_consents SET terms_version = '1.4' WHERE user_id = $1", [user.id]);
  const first = await start(user);
  await settle(user, first.runId, new Date(), { keyRefused: true });
  assert.deepEqual(await code(user), [409, "CODE_KEY_REFUSED"]);
  assert.equal((await save(user)).data.status, "OK");
  assert.deepEqual(await code(user), [201, undefined]);
  assert.deepEqual(await code(await withKey(await person("PRO", "1.4", 0))), [402, "INSUFFICIENT_CREDITS"]);
});

test("each model call asks for the key again: a withdrawn agreement, a deleted key and the call limit end it", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const run = await start(user);
  const ask = (env: Partial<CoreEnv> = {}) => inside(user, `/internal/code-runs/${run.runId}/own-key`, {}, {}, env);
  assert.equal((await ask({ CODE_KEY_MAX_CALLS: "2" })).status, 200);
  assert.equal((await ask({ CODE_KEY_MAX_CALLS: "2" })).status, 200);
  const over = await ask({ CODE_KEY_MAX_CALLS: "2" });
  assert.deepEqual([over.status, over.error?.code, over.error?.details], [429, "CODE_KEY_CALL_LIMIT", { company: "ANTHROPIC" }]);
  assert.equal((await ask({ OWN_CODE_KEYS_ENABLED: "" })).error?.code, "FEATURE_DISABLED");
  await db!.pg.query("UPDATE user_consents SET ai_transfer_at = NULL, ai_transfer_version = NULL WHERE user_id = $1", [user.id]);
  assert.equal((await ask()).error?.code, "CONSENT_REQUIRED");
  await db!.pg.query("UPDATE user_consents SET ai_transfer_at = now(), ai_transfer_version = '1.0' WHERE user_id = $1", [user.id]);
  const other = await person();
  assert.equal((await inside(other, `/internal/code-runs/${run.runId}/own-key`)).status, 404, "another user's run");
  // Not for a user's own token, and not cached by anything on the way.
  assert.equal((await call(user, "POST", `/internal/code-runs/${run.runId}/own-key`, {})).status, 401);

  const ended: Array<{ path: string; body: string }> = [];
  const CODE = { fetch: async (request: Request) => {
    ended.push({ path: new URL(request.url).pathname, body: await request.text() });
    return Response.json({ data: {} });
  } };
  assert.equal((await call(user, "DELETE", "/me/code-keys/ANTHROPIC", undefined, {}, { CODE })).status, 204);
  assert.deepEqual(ended, [{ path: `/internal/code/sessions/${run.sessionId}/end`, body: '{"code":"CODE_KEY_DELETED"}' }]);
  assert.equal((await ask()).error?.code, "CODE_KEY_DELETED");
  const list = await call(user, "GET", "/me/code-keys");
  assert.deepEqual([list.data.keys, asJsonObject(Array.isArray(list.data.companies) ? list.data.companies[0] : null).consentRequired], [[], true]);
  assert.equal((await save(user)).error?.code, "CONNECTION_CONSENT_REQUIRED", "a new key needs a new agreement");
});

test("own-key runs have limits of their own: 25 credits in 5 hours, open while anything is left, then purchased credits", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const now = new Date();
  // 24 of 25 credits used, and a run that holds 6: another one still starts.
  const first = await start(user, { at: now });
  await db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = 144000 WHERE run_id = $1", [first.runId]);
  assert.equal((await start(user, { at: later(now, 1) })).status, 201);
  const third = await start(user, { at: later(now, 2) });
  assert.equal(third.status, 201);
  await db!.pg.query("UPDATE code_run_credits SET status = 'SETTLED', settled_micro = 6000 WHERE run_id = $1", [third.runId]);
  const refused = await start(user, { at: later(now, 3) });
  assert.deepEqual([refused.status, refused.error?.code, refused.error?.details.keySource, refused.error?.details.reason], [429, "CODE_LIMIT_REACHED", "OWN_KEY", "USED"]);
  // Runs on credits are counted apart.
  const credits = await start(user, { ownKey: false, at: later(now, 3) });
  assert.equal(credits.status, 201);
  const limits = await call(user, "GET", "/me/code-limits", undefined, { now: () => later(now, 3) });
  const own = asJsonObject(limits.data.ownKey);
  assert.deepEqual([asJsonObject(own.blocked).keySource, limits.data.blocked === null || asJsonObject(limits.data.blocked).keySource === "CREDITS"], ["OWN_KEY", true]);
  assert.deepEqual((Array.isArray(own.limits) ? own.limits : []).map((one) => asJsonObject(one).usedPercent), [100, 5]);
  assert.equal((await call(await person("FREE"), "GET", "/me/code-limits")).data.ownKey, null);
  const reference = `topup-${crypto.randomUUID()}`;
  await db!.pg.query("INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status) VALUES (gen_random_uuid(), $1, 'APP_STORE', $2, $3, 'CONSUMED')", [user.id, reference, PRODUCT]);
  await db!.pg.query(`INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at)
    SELECT gen_random_uuid(), $1, 'PURCHASE', 6000000, (SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1) + 6000000, $2, now()`, [user.id, reference]);
  const bought = await start(user, { at: later(now, 4) });
  assert.deepEqual([bought.status, bought.data.purchasedCredits, bought.data.reservedMicro], [201, true, "37008"]);
});

test("ULTRA has a weekly limit only, and CODE_LIMITS replaces either block alone", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person("ULTRA"));
  const names = async (env: Partial<CoreEnv> = {}) => {
    const own = asJsonObject((await call(user, "GET", "/me/code-limits", undefined, {}, env)).data.ownKey).limits;
    return (Array.isArray(own) ? own : []).map((one) => asJsonObject(one).limit);
  };
  assert.deepEqual(await names(), ["WEEK"]);
  assert.deepEqual(await names({ CODE_LIMITS: JSON.stringify({ OWN: { ULTRA: { FIVE_HOURS: 1 } } }) }), ["FIVE_HOURS"]);
  assert.deepEqual(await names({ CODE_LIMITS: JSON.stringify({ PUSH: { ULTRA: { FIVE_HOURS: 1 } } }) }), ["WEEK"]);
});

test("account deletion removes the key at once; FREE keeps it, unusable and deletable", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const free: Person = { ...user, plan: "FREE" };
  const list = await call(free, "GET", "/me/code-keys");
  assert.deepEqual([list.data.available, list.data.reason, Array.isArray(list.data.keys) && list.data.keys.length], [false, "PLAN_REQUIRED", 1]);
  await db!.pg.query("UPDATE users SET plan = 'FREE' WHERE id = $1", [user.id]);
  assert.equal((await start(user)).error?.code, "PLAN_REQUIRED");
  assert.equal((await call(user, "DELETE", "/me")).status, 204);
  assert.equal((await row("SELECT count(*)::int AS n FROM code_api_keys WHERE user_id = $1", [user.id])).n, 0);
  assert.equal((await row("SELECT count(*)::int AS n FROM connection_consents WHERE user_id = $1 AND withdrawn_at IS NULL", [user.id])).n, 0);
  const other = await withKey(await person());
  assert.equal((await call({ ...other, plan: "FREE" }, "DELETE", "/me/code-keys/ANTHROPIC")).status, 204);
});

test("a published project of a session that ran on an own key leaves no career draft for the Bot to read", { skip: URL_ ? false : SKIP }, async () => {
  const user = await withKey(await person());
  const publish = (sessionId: string) => inside(user, `/internal/code-sessions/${sessionId}/published`,
    { userId: user.id, sessionId, publishId: crypto.randomUUID(), repo: "ada/app", prUrl: null, title: "T", summary: "S", files: [] });
  const own = await publish((await start(user)).sessionId);
  assert.deepEqual([own.status, own.data], [200, { evidenceId: null, approvalId: null }]);
  assert.equal((await row("SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1", [user.id])).n, 0);
  assert.equal((await publish((await start(user, { ownKey: false })).sessionId)).status, 201);
});

test("the marked key is in no log line, stored row, audit row or answer", { skip: URL_ ? false : SKIP }, async (t) => {
  const lines: Array<string> = [];
  for (const name of ["log", "info", "warn", "error"] as const) {t.mock.method(console, name, (...parts: Array<unknown>) => { lines.push(parts.map(String).join(" ")); });}
  const captured: Array<string> = [];
  const capture = (...parts: Array<unknown>): void => { captured.push(parts.map((part) => (part instanceof Error ? String(part.stack) : JSON.stringify(part))).join(" ")); };
  const user = await withKey(await person());
  await save(user, "ANTHROPIC", KEY, { fetch: offline, capture });
  await save(user, "ANTHROPIC", KEY, { fetch: company(500), capture });
  const run = await start(user);
  await inside(user, `/internal/code-runs/${run.runId}/own-key`);
  await inside(user, `/internal/code-runs/${run.runId}/own-key`, {}, {}, { VAULT_MASTER_KEY: Buffer.alloc(32, 8).toString("base64") });
  await settle(user, run.runId, new Date());
  t.mock.restoreAll();
  assert.equal([...lines, ...captured].join("\n").includes(MARK), false);
  const tables = await db!.pg.query("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('public', 'code', 'access')");
  for (const { name } of tables.rows) {
    const found = await row(`SELECT count(*)::int AS n FROM ${name} t WHERE t::text LIKE $1`, [`%${MARK}%`]);
    assert.equal(found.n, 0, `${name} holds the key`);
  }
});

test("an agreement withdrawn while the company checks the key leaves no key row", { skip: URL_ ? false : SKIP }, async () => {
  const user = await person();
  await agree(user);
  const withdrawing: typeof fetch = async () => {
    await db!.pg.query("UPDATE connection_consents SET withdrawn_at = now() WHERE user_id = $1", [user.id]);
    return new Response("{}", { status: 200 });
  };
  const res = await save(user, "ANTHROPIC", KEY, { fetch: withdrawing });
  assert.deepEqual([res.status, res.error?.code], [403, "CONNECTION_CONSENT_REQUIRED"]);
  assert.equal((await row("SELECT count(*)::int AS n FROM code_api_keys WHERE user_id = $1", [user.id])).n, 0);
});
