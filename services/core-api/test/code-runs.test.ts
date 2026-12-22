import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CODE_MODEL_MICRO_PER_1M, codeRunCostMicro, containerCostMicro } from "../src/code-run-prices.ts";
import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import type { QueryResult } from "../src/db.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { readJson } from "../test-support/recorder.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SESSION = "0f3c2a1b-1111-4222-8333-444455556666";
const RUN = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SECRET = "[REDACTED-SECRET-5d3f1d20]";
const NOW = "2026-12-16T00:00:00.000Z";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const ENV: CoreEnv = {
  APP_ENV: "production",
  INTERNAL_API_SECRET: SECRET,
  OPENROUTER_PROVISIONING_KEY: "[REDACTED-SECRET-e3cfab3e]",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: PEM,
};

type Row = QueryResult["rows"][number];
type Call = { sql: string; params: Array<unknown> };
type Fetched = { url: string; method: string; body: string };

interface World {
  /** The AI transfer agreement (default true). */
  agreed?: boolean;
  plan?: string;
  balance?: number;
  sessionRepo?: string | null;
  installation?: boolean;
  run?: Row | null;
  stale?: Array<Row>;
  inserted?: boolean;
  /** The key route's claim finds the run reserved and keyless (default true). */
  claim?: boolean;
  /** Storing the issued key's hash fails. */
  storeFails?: boolean;
  keyStatus?: number;
  keyUsage?: number;
  pullStatus?: number;
  tokenStatus?: number;
  /** A stored GitHub user token row; with USER_ENV the publish routes act as the user. */
  userToken?: Row;
  /** Rows the free-blank-run count sees (status, settled_micro, input_tokens, updated_at, user_id). */
  zeroRows?: Array<Row>;
  env?: CoreEnv;
}

const USER_TOKEN = "ghu_UserTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const USER_ENV: CoreEnv = { ...ENV, GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "client-secret", TOKEN_ENCRYPTION_KEY: "enc-key" };

/** A user token row as core stores it, sealed for USER; access expiry as given. */
const userTokenRow = async (accessExpiresAt: string): Promise<Row> => {
  const key = await masterKey("enc-key");
  const access = await encryptAes(key, USER_TOKEN, USER, "github_user");
  const refresh = await encryptAes(key, "ghr_RefreshABCDEFGHIJKLMNOPQRSTUVWXYZ012345", USER, "github_user");
  return {
    github_login: "ada-gh", access_ciphertext: bytesToBase64(access.ciphertext), access_nonce: bytesToBase64(access.nonce), access_expires_at: accessExpiresAt,
    refresh_ciphertext: bytesToBase64(refresh.ciphertext), refresh_nonce: bytesToBase64(refresh.nonce), refresh_expires_at: "2027-06-01T00:00:00Z",
  };
};

const rows = (list: Array<Row>): QueryResult => ({ rows: list, rowCount: list.length });

const answer = (world: World, calls: Array<Call>) => async (sql: string, params: Array<unknown> = []): Promise<QueryResult> => {
  calls.push({ sql, params });
  if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
  if (sql.includes("ai_transfer_at")) {return rows([{ reference_data: world.agreed !== false }]);}
  if (sql.includes("FROM users") && sql.includes("display_name")) {
    return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: world.plan ?? "ULTRA", subscription_status: "ACTIVE", created_at: NOW, is_employer: false }]);
  }
  if (sql.startsWith("SELECT repo_full_name FROM code.code_sessions")) {
    return world.sessionRepo === undefined ? rows([]) : rows([{ repo_full_name: world.sessionRepo }]);
  }
  if (sql.startsWith("SELECT installation_id")) {return rows(world.installation === false ? [] : [{ installation_id: "42" }]);}
  if (sql.startsWith("SELECT github_login")) {return rows(world.userToken ? [world.userToken] : []);}
  if (sql.startsWith("SELECT run_id, model, managed_key_hash FROM code_run_credits")) {return rows(world.stale ?? []);}
  if (sql.includes("FROM code_run_credits") && sql.includes("settled_micro = 0")) {
    const userId = String(params[0]);
    const since = String(params[1]);
    const n = (world.zeroRows ?? []).filter((row) => row.user_id === userId
      && row.status === "SETTLED" && Number(row.settled_micro) === 0 && row.input_tokens !== null
      && String(row.updated_at) >= since).length;
    return rows([{ n }]);
  }
  if (sql.includes("FROM billing_ledger")) {return rows([{ balance_after: String(world.balance ?? 50_000_000) }]);}
  if (sql.includes("FROM ai_usage")) {return rows([{ settled: "0" }]);}
  if (sql.includes("AS reserved")) {return rows([{ reserved: "0" }]);}
  if (sql.startsWith("INSERT INTO code_run_credits")) {return rows(world.inserted === false ? [] : [{ amount_micro: String(params[4]) }]);}
  if (sql.includes("FROM code_run_credits r JOIN code.code_sessions")) {return rows(world.run ? [world.run] : []);}
  if (sql.startsWith("UPDATE code_run_credits SET managed_key_hash = $2") && world.storeFails) {throw new Error("db down");}
  if (sql.includes("SET managed_key_hash = ''")) {return rows(world.claim === false ? [] : [{ amount_micro: "15000000" }]);}
  if (sql.includes("UPDATE code_run_credits") && sql.includes("'SETTLED'")) {
    // A stale settle has no world.run; a settle of a run already SETTLED claims nothing.
    return rows(world.run === undefined || world.run?.status === "RESERVED" ? [{ settled_micro: String(params[1]) }] : []);
  }
  return rows([]);
};

const fetcher = (world: World, fetched: Array<Fetched>) => async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method ?? "GET";
  fetched.push({ url, method, body: typeof init?.body === "string" ? init.body : "" });
  if (url.endsWith("/api/v1/keys") && method === "POST") {
    return Response.json({ key: "sk-or-v1-issued", data: { hash: "hash-1" } }, { status: world.keyStatus ?? 200 });
  }
  if (url.includes("/api/v1/keys/") && method === "DELETE") {return new Response(null, { status: 204 });}
  if (url.includes("/api/v1/keys/") && method === "GET") {return Response.json({ data: { usage: world.keyUsage ?? 0 } });}
  // The only stored user tokens here are revoked ones: GitHub refuses their refresh.
  if (url === "https://github.com/login/oauth/access_token") {return Response.json({ error: "bad_refresh_token" });}
  if (url.includes("/access_tokens")) {
    return world.tokenStatus ? Response.json({ message: "no" }, { status: world.tokenStatus }) : Response.json({ token: "ghs_installation" });
  }
  if (url.endsWith("/pulls") && method === "POST") {
    const status = world.pullStatus ?? 201;
    return status === 201 ? Response.json({ html_url: "https://github.com/ada/app/pull/9" }, { status }) : Response.json({ message: "exists" }, { status });
  }
  if (url.includes("/pulls?state=open")) {return Response.json([{ html_url: "https://github.com/ada/app/pull/4" }]);}
  return new Response("not found", { status: 404 });
};

const call = async (path: string, body: unknown, world: World = {}, headers: Record<string, string> = { "x-push-internal-secret": SECRET, "x-push-act-as": USER }) => {
  resetLimits();
  const calls: Array<Call> = [];
  const fetched: Array<Fetched> = [];
  const deps: Deps = { query: answer(world, calls), now: () => new Date(NOW), fetch: fetcher(world, fetched) };
  const res = await handle(new Request(`https://core.internal${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }), world.env ?? ENV, deps);
  const json = await readJson<{ data?: Record<string, string | null>; error?: { code: string; details?: { field?: string } } }>(res);
  return { res, json, calls, fetched };
};

const START = { runId: RUN, sessionId: SESSION, model: "anthropic/claude-sonnet-5-5", repoFullName: "ada/app" };

test("code run routes refuse a user's bearer token and a wrong internal secret", async () => {
  const bearer = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app" }, { authorization: "Bearer t" });
  assert.equal(bearer.res.status, 401);
  assert.equal(bearer.fetched.length, 0);
  const wrong = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app" }, { "x-push-internal-secret": "nope", "x-push-act-as": USER });
  assert.equal(wrong.res.status, 401);
});

test("start reserves the plan cap and mints the repository token, and issues no key", async () => {
  const { res, json, calls, fetched } = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app" });
  assert.equal(res.status, 201);
  const { timingMs, ...grant } = json.data ?? {};
  assert.deepEqual(grant, { runId: RUN, reservedMicro: "15000000", githubToken: "ghs_installation" });
  // Step timings only: numbers, no token.
  assert.deepEqual(Object.keys(timingMs ?? {}).sort(), ["github", "lookup", "reserve", "stale"]);
  assert.ok(Object.values(timingMs ?? {}).every((value) => typeof value === "number" && value >= 0));
  const insert = calls.find((item) => item.sql.startsWith("INSERT INTO code_run_credits"));
  assert.deepEqual(insert?.params.slice(0, 5), [RUN, SESSION, USER, "anthropic/claude-sonnet-5-5", "15000000"]);
  assert.equal(fetched.some((item) => item.url.includes("/api/v1/keys")), false);
  assert.equal(calls.some((item) => item.sql.includes("managed_key_hash =")), false);
  const minted = fetched.find((item) => item.url.endsWith("/app/installations/42/access_tokens"));
  assert.deepEqual(JSON.parse(minted?.body ?? "{}"), {
    repositories: ["app"], permissions: { contents: "read", metadata: "read" },
  });
});

const KEY = `/api/v1/internal/code-runs/${RUN}/key`;

test("key issues one key capped at the run's reservation and stores its hash", async () => {
  const logged: Array<unknown> = [];
  const original = { info: console.info, error: console.error, log: console.log, warn: console.warn };
  for (const name of ["info", "error", "log", "warn"] as const) {console[name] = (...args: Array<unknown>) => { logged.push(args); };}
  let issued;
  try {
    issued = await call(KEY, {}, {});
  } finally {
    Object.assign(console, original);
  }
  const { res, json, calls, fetched } = issued;
  assert.equal(res.status, 201);
  const { timingMs, ...body } = json.data ?? {};
  assert.deepEqual(body, { runId: RUN, openrouterKey: "sk-or-v1-issued" });
  assert.deepEqual(Object.keys(timingMs ?? {}), ["key"]);
  const claim = calls.find((item) => item.sql.includes("SET managed_key_hash = ''"));
  assert.ok(claim?.sql.includes("status = 'RESERVED' AND managed_key_hash IS NULL"));
  assert.deepEqual(claim?.params.slice(0, 2), [RUN, USER]);
  const key = fetched.find((item) => item.url.endsWith("/api/v1/keys"));
  assert.deepEqual(JSON.parse(key?.body ?? "{}"), { name: `push-run-${RUN}`, limit: 6 });  // 15M micro-credits pay for $6 at x2.5
  const stored = calls.find((item) => item.sql.startsWith("UPDATE code_run_credits SET managed_key_hash = $2"));
  assert.deepEqual(stored?.params.slice(0, 2), [RUN, "hash-1"]);
  assert.equal(JSON.stringify(logged).includes("sk-or-v1-issued"), false);
});

test("key never issues a second key: a run that has one, or is no longer reserved, gets 409", async () => {
  const reserved = { model: "anthropic/claude-sonnet-5-5", status: "RESERVED", managed_key_hash: "hash-1", created_at: NOW, repo_full_name: "ada/app" };
  const again = await call(KEY, {}, { claim: false, run: reserved });
  assert.equal(again.res.status, 409);
  assert.equal(again.json.error?.code, "RUN_KEY_ISSUED");
  const settled = await call(KEY, {}, { claim: false, run: { ...reserved, status: "SETTLED" } });
  assert.equal(settled.json.error?.code, "RUN_NOT_RESERVED");
  const missing = await call(KEY, {}, { claim: false, run: null });
  assert.equal(missing.res.status, 404);
  for (const result of [again, settled, missing]) {
    assert.equal(result.fetched.length, 0);
    assert.equal(JSON.stringify(result.json).includes("sk-or-v1"), false);
  }
  const extra = await call(KEY, { limit: 1 }, {});
  assert.equal(extra.res.status, 400);
  assert.equal(extra.fetched.length, 0);
});

test("key refuses a user's bearer token, a wrong internal secret, and a bad run id", async () => {
  const bearer = await call(KEY, {}, {}, { authorization: "Bearer t" });
  assert.equal(bearer.res.status, 401);
  const wrong = await call(KEY, {}, {}, { "x-push-internal-secret": "wrong-secret-value-0000", "x-push-act-as": USER });
  assert.equal(wrong.res.status, 401);
  const anonymous = await call(KEY, {}, {}, { "x-push-internal-secret": SECRET });
  assert.equal(anonymous.res.status, 401);
  for (const result of [bearer, wrong, anonymous]) {assert.equal(result.fetched.length, 0);}
  const bad = await call("/api/v1/internal/code-runs/not-a-uuid/key", {}, {});
  assert.equal(bad.res.status, 400);
});

test("a key that cannot be issued, or stored, releases the reservation and revokes what was issued", async () => {
  const refused = await call(KEY, {}, { keyStatus: 500 });
  assert.equal(refused.res.status, 502);
  assert.equal(refused.json.error?.code, "MODEL_KEY_ERROR");
  assert.ok(refused.calls.some((item) => item.sql.includes("SET status = 'RELEASED'") && item.params[0] === RUN));
  assert.equal(refused.fetched.some((item) => item.method === "DELETE"), false);
  const unstored = await call(KEY, {}, { storeFails: true });
  assert.equal(unstored.res.status, 500);
  assert.equal(JSON.stringify(unstored.json).includes("sk-or-v1-issued"), false);
  assert.ok(unstored.fetched.some((item) => item.method === "DELETE" && item.url.endsWith("/api/v1/keys/hash-1")));
  assert.ok(unstored.calls.some((item) => item.sql.includes("SET key_revoked = true") && item.params[0] === RUN));
  assert.ok(unstored.calls.some((item) => item.sql.includes("SET status = 'RELEASED'") && item.params[0] === RUN));
});

test("start fails with GITHUB_REPO_NOT_ALLOWED when the installation cannot reach the repository", async () => {
  const { res, json, calls } = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", tokenStatus: 422 });
  assert.equal(res.status, 403);
  assert.equal(json.error?.code, "GITHUB_REPO_NOT_ALLOWED");
  assert.ok(calls.some((item) => item.sql.includes("SET status = 'RELEASED'") && item.params[0] === RUN));
});

test("a mint that fails while credits are reserved releases the reservation", async () => {
  const { res, json, calls, fetched } = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", tokenStatus: 500 });
  assert.equal(res.status, 502);
  assert.equal(json.error?.code, "GITHUB_API_ERROR");
  assert.equal(fetched.some((item) => item.url.includes("/api/v1/keys")), false);
  assert.ok(calls.some((item) => item.sql.includes("SET status = 'RELEASED'") && item.params[0] === RUN));
});

test("a reservation that fails drops the token minted alongside it, whether the mint worked or not", async () => {
  for (const world of [{ balance: 0 }, { inserted: false }, { balance: 0, tokenStatus: 500 }]) {
    const { res, json, fetched } = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", ...world });
    assert.equal(res.status, world.inserted === false ? 409 : 402);
    assert.equal(json.error?.code, world.inserted === false ? "RUN_ALREADY_RESERVED" : "INSUFFICIENT_CREDITS");
    assert.ok(!JSON.stringify(json).includes("ghs_installation"));
    assert.equal(fetched.some((item) => item.url.endsWith("/api/v1/keys")), false);
  }
});

test("start without a repository mints no GitHub token", async () => {
  const { res, json, fetched } = await call("/api/v1/internal/code-runs", { ...START, repoFullName: null }, { sessionRepo: null, plan: "PRO" });
  assert.equal(res.status, 201);
  assert.equal(json.data?.githubToken, null);
  assert.equal(json.data?.reservedMicro, "12000000");
  assert.equal(fetched.some((item) => item.url.includes("github.com")), false);
});

test("start refuses an unknown model, another repository, a missing GitHub install, and an empty balance", async () => {
  const model = await call("/api/v1/internal/code-runs", { ...START, model: "openai/gpt-4o" }, { sessionRepo: "ada/app" });
  assert.equal(model.res.status, 400);
  assert.equal(model.json.error?.details?.field, "model");
  const repo = await call("/api/v1/internal/code-runs", { ...START, repoFullName: "eve/other" }, { sessionRepo: "ada/app" });
  assert.equal(repo.res.status, 400);
  const missing = await call("/api/v1/internal/code-runs", START, {});
  assert.equal(missing.res.status, 404);
  const github = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", installation: false });
  assert.equal(github.json.error?.code, "GITHUB_NOT_CONNECTED");
  const broke = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", balance: 0 });
  assert.equal(broke.res.status, 402);
  for (const result of [model, repo, missing, github, broke]) {
    assert.equal(result.fetched.some((item) => item.url.endsWith("/api/v1/keys")), false);
  }
});

test("a reservation left by a dead runner is settled at its key's spend on the next start", async () => {
  const { res, calls, fetched } = await call("/api/v1/internal/code-runs", START, {
    sessionRepo: "ada/app", keyUsage: 0.123456, stale: [{ run_id: "old-run", model: "anthropic/claude-opus-5-5", managed_key_hash: "old-hash" }],
  });
  assert.equal(res.status, 201);
  const settled = calls.find((item) => item.sql.includes("'SETTLED'") && item.params[0] === "old-run");
  // $0.123456 of key spend, charged x2.5.
  assert.equal(settled?.params[1], "308640");
  const usage = calls.find((item) => item.sql.startsWith("INSERT INTO ai_usage"));
  assert.equal(usage?.params[2], "anthropic/claude-opus-5-5");
  assert.ok(fetched.some((item) => item.method === "DELETE" && item.url.endsWith("/old-hash")));
});

test("settle charges the tokens at the model's price, records ai_usage, and revokes the key", async () => {
  const run = {
    model: "anthropic/claude-sonnet-5-5", status: "RESERVED", settled_micro: null, managed_key_hash: "hash-1", key_revoked: false,
    created_at: "2026-12-15T23:50:00.000Z", repo_full_name: "ada/app",
  };
  const usage = { input: 1000, output: 500, reasoning: 100, cacheRead: 10_000, cacheWrite: 0 };
  const { res, json, calls, fetched } = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage }, { run });
  assert.equal(res.status, 200);
  // Tokens 1000 x 2 + 10000 x 0.2 + 600 x 10 = 10,000 micro-USD, plus 600 s of standard-2 at 35.84 = 21,504; x2.5.
  assert.deepEqual(json.data, { runId: RUN, status: "SETTLED", chargedMicro: "78760" });
  const update = calls.find((item) => item.sql.startsWith("UPDATE code_run_credits") && item.sql.includes("'SETTLED'"));
  assert.deepEqual(update?.params.slice(0, 7), [RUN, "78760", 1000, 600, 10_000, 0, NOW]);
  const row = calls.find((item) => item.sql.startsWith("INSERT INTO ai_usage"));
  assert.deepEqual(row?.params.slice(1, 6), [USER, "anthropic/claude-sonnet-5-5", 1000, 600, "78760"]);
  assert.ok(fetched.some((item) => item.method === "DELETE" && item.url.endsWith("/hash-1")));
  const bad = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage: { ...usage, input: -1 } }, { run });
  assert.equal(bad.res.status, 400);
});

test("settle prices container time by the instance the run used; none means standard-2", async () => {
  const run = {
    model: "anthropic/claude-sonnet-5-5", status: "RESERVED", settled_micro: null, managed_key_hash: "hash-1", key_revoked: false,
    created_at: "2026-12-15T23:50:00.000Z", repo_full_name: "ada/app",
  };
  const usage = { input: 1000, output: 500, reasoning: 100, cacheRead: 10_000, cacheWrite: 0 };
  // Tokens 10,000 micro-USD plus 600 s of standard-1 at 20.56 = 12,336; x2.5.
  const small = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, instance: "standard-1" }, { run });
  assert.equal(small.res.status, 200);
  assert.equal(small.json.data?.chargedMicro, "55840");
  const named = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, instance: "standard-2" }, { run });
  assert.equal(named.json.data?.chargedMicro, "78760");
  const unknown = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, instance: "standard-4" }, { run });
  assert.equal(unknown.res.status, 400);
  assert.equal(unknown.calls.some((item) => item.sql.includes("'SETTLED'")), false);
});

const reserved = () => ({
  model: "anthropic/claude-sonnet-5-5", status: "RESERVED", settled_micro: null, managed_key_hash: "hash-1",
  key_revoked: false, created_at: "2026-12-15T23:50:00.000Z", repo_full_name: "ada/app",
});
const usage = { input: 1000, output: 500, reasoning: 100, cacheRead: 10_000, cacheWrite: 0 };
const zero = (userId: string, updatedAt: string, inputTokens: number | null = 10) => ({
  user_id: userId, status: "SETTLED", settled_micro: "0", input_tokens: inputTokens, updated_at: updatedAt,
});
const TODAY = "2026-12-15T16:00:00.000Z";
const YESTERDAY = "2026-12-15T14:59:59.999Z";

test("settle with waive charges 0, keeps the token counts, and a second settle changes nothing", async () => {
  const world = { run: reserved(), zeroRows: [] as Array<Row> };
  const { res, json, calls } = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true }, world);
  assert.equal(res.status, 200);
  assert.deepEqual(json.data, { runId: RUN, status: "SETTLED", chargedMicro: "0" });
  const update = calls.find((item) => item.sql.startsWith("UPDATE code_run_credits") && item.sql.includes("'SETTLED'"));
  assert.deepEqual(update?.params.slice(0, 7), [RUN, "0", 1000, 600, 10_000, 0, NOW]);
  const row = calls.find((item) => item.sql.startsWith("INSERT INTO ai_usage"));
  assert.deepEqual(row?.params.slice(1, 6), [USER, "anthropic/claude-sonnet-5-5", 1000, 600, "0"]);
  assert.ok(calls.some((item) => item.sql.includes("FROM users WHERE id = $1 FOR NO KEY UPDATE")));
  const count = calls.find((item) => item.sql.includes("settled_micro = 0"));
  assert.deepEqual(count?.params, [USER, "2026-12-15T15:00:00.000Z"]);
  assert.ok(count?.sql.includes("input_tokens IS NOT NULL"));

  // The run is already settled: the second call claims nothing and writes no usage.
  const again = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true },
    { run: { ...reserved(), status: "SETTLED", settled_micro: "0" }, zeroRows: [] });
  assert.equal(again.res.status, 200);
  assert.deepEqual(again.json.data, { runId: RUN, status: "SETTLED", chargedMicro: "0" });
  assert.equal(again.calls.some((item) => item.sql.startsWith("INSERT INTO ai_usage")), false);

  const bad = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: "yes" }, world);
  assert.equal(bad.res.status, 400);
});

test("a waived settle stores zero input tokens as 0, never NULL", async () => {
  const empty = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const { calls } = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage: empty, waive: true },
    { run: reserved(), zeroRows: [] });
  const update = calls.find((item) => item.sql.startsWith("UPDATE code_run_credits") && item.sql.includes("'SETTLED'"));
  assert.equal(update?.params[2], 0);
  const row = calls.find((item) => item.sql.startsWith("INSERT INTO ai_usage"));
  assert.equal(row?.params[3], 0);
});

test("the fourth waived run of a KST day is charged normally", async () => {
  const zeroRows = [zero(USER, TODAY), zero(USER, TODAY), zero(USER, TODAY)];
  const { res, json, calls } = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true },
    { run: reserved(), zeroRows });
  assert.equal(res.status, 200);
  // Tokens 10,000 micro-USD plus 600 s of standard-2, x2.5.
  assert.deepEqual(json.data, { runId: RUN, status: "SETTLED", chargedMicro: "78760" });
  const update = calls.find((item) => item.sql.startsWith("UPDATE code_run_credits") && item.sql.includes("'SETTLED'"));
  assert.equal(update?.params[1], "78760");
});

test("a waived run from yesterday KST and another user's runs do not use today's free slots", async () => {
  const yesterday = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true },
    { run: reserved(), zeroRows: [zero(USER, TODAY), zero(USER, TODAY), zero(USER, YESTERDAY)] });
  assert.equal(yesterday.json.data?.chargedMicro, "0");

  const other = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true },
    { run: reserved(), zeroRows: [zero(OTHER, TODAY), zero(OTHER, TODAY), zero(OTHER, TODAY), zero(USER, TODAY)] });
  assert.equal(other.json.data?.chargedMicro, "0");
});

test("a stale zero-spend settle has no input tokens, so it does not use a free slot", async () => {
  const { json } = await call(`/api/v1/internal/code-runs/${RUN}/settle`, { usage, waive: true }, {
    run: reserved(),
    zeroRows: [zero(USER, TODAY), zero(USER, TODAY), zero(USER, TODAY, null)],
  });
  assert.equal(json.data?.chargedMicro, "0");
});

test("pull-request opens the run's branch against the base, or returns the one already open", async () => {
  const run = { model: "openai/gpt-6-luna", status: "SETTLED", repo_full_name: "ada/app" };
  const draft = { head: "push/code-0f3c2a1b", base: "main", title: "Rename the flag", body: "Model: openai/gpt-6-luna" };
  const opened = await call(`/api/v1/internal/code-runs/${RUN}/pull-request`, draft, { run });
  assert.equal(opened.res.status, 201);
  assert.equal(opened.json.data?.url, "https://github.com/ada/app/pull/9");
  assert.equal(opened.json.data?.as, "app");
  const posted = opened.fetched.find((item) => item.url === "https://api.github.com/repos/ada/app/pulls");
  assert.deepEqual(JSON.parse(posted?.body ?? "{}"), draft);
  const minted = opened.fetched.find((item) => item.url.includes("/access_tokens"));
  assert.deepEqual(JSON.parse(minted?.body ?? "{}"), { repositories: ["app"], permissions: { contents: "read", pull_requests: "write", metadata: "read" } });
  const existing = await call(`/api/v1/internal/code-runs/${RUN}/pull-request`, draft, { run, pullStatus: 422 });
  assert.equal(existing.json.data?.url, "https://github.com/ada/app/pull/4");
  const foreign = await call(`/api/v1/internal/code-runs/${RUN}/pull-request`, { ...draft, head: "main" }, { run });
  assert.equal(foreign.res.status, 400);
});

test("push-token mints a token for the run's repository only, and needs a repository and an installation", async () => {
  const run = { model: "openai/gpt-6-luna", status: "SETTLED", repo_full_name: "ada/app" };
  const minted = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { run });
  assert.equal(minted.res.status, 200);
  assert.deepEqual(minted.json.data, { githubToken: "ghs_installation", as: "app" });
  const request = minted.fetched.find((item) => item.url.includes("/access_tokens"));
  assert.deepEqual(JSON.parse(request?.body ?? "{}"), {
    repositories: ["app"], permissions: { contents: "write", pull_requests: "write", metadata: "read" },
  });
  const scratch = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { run: { ...run, repo_full_name: null } });
  assert.equal(scratch.json.error?.code, "REPO_REQUIRED");
  const unconnected = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { run, installation: false });
  assert.equal(unconnected.json.error?.code, "GITHUB_NOT_CONNECTED");
  const missing = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { run: null });
  assert.equal(missing.res.status, 404);
  const extra = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, { token: "x" }, { run });
  assert.equal(extra.res.status, 400);
});

test("push-token and pull-request act as the user when they authorized the app, and as the app otherwise", async () => {
  const run = { model: "openai/gpt-6-luna", status: "SETTLED", repo_full_name: "ada/app" };
  const world = { run, env: USER_ENV, userToken: await userTokenRow("2026-12-16T08:00:00Z") };
  const pushed = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, world);
  assert.deepEqual(pushed.json.data, { githubToken: USER_TOKEN, as: "user" });
  assert.equal(pushed.fetched.length, 0);

  const draft = { head: "push/code-0f3c2a1b", base: "main", title: "Rename the flag", body: "b" };
  const opened = await call(`/api/v1/internal/code-runs/${RUN}/pull-request`, draft, world);
  assert.deepEqual(opened.json.data, { url: "https://github.com/ada/app/pull/9", as: "user" });
  const posted = opened.fetched.find((item) => item.url === "https://api.github.com/repos/ada/app/pulls");
  assert.ok(posted);
  assert.equal(opened.fetched.some((item) => item.url.includes("/access_tokens")), false);

  // Refresh refused (revoked): the pair goes and the push falls back to the scoped installation token.
  const revoked = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { ...world, userToken: await userTokenRow("2026-12-15T00:00:00Z") });
  assert.deepEqual(revoked.json.data, { githubToken: "ghs_installation", as: "app" });
  assert.ok(revoked.calls.some((call) => call.sql.startsWith("DELETE FROM github_user_tokens")));

  // Still needs the installation: a user token alone does not publish.
  const unconnected = await call(`/api/v1/internal/code-runs/${RUN}/push-token`, {}, { ...world, installation: false });
  assert.equal(unconnected.json.error?.code, "GITHUB_NOT_CONNECTED");
  assert.equal(JSON.stringify(unconnected.json).includes(USER_TOKEN), false);
});

test("an agreement taken back while the key is made leaves no usable key", async () => {
  const world: World = { run: { run_id: RUN, amount_micro: "15000000", status: "RESERVED" } };
  let asked = 0;
  Object.defineProperty(world, "agreed", { get: () => { asked += 1; return asked === 1; } });
  const { res, json, fetched } = await call(`/api/v1/internal/code-runs/${RUN}/key`, {}, world);
  assert.equal(res.status, 403);
  assert.equal(json.error?.code, "CONSENT_REQUIRED");
  assert.deepEqual(fetched.map((c) => c.method), ["POST", "DELETE"]);
});

test("no run starts and no key is made without the AI transfer agreement", async () => {
  const { res, json, calls, fetched } = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", agreed: false });
  assert.equal(res.status, 403);
  assert.equal(json.error?.code, "CONSENT_REQUIRED");
  assert.equal(fetched.length, 0);
  assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO code_run_credits")));
});

test("a run start never hands out the user token", async () => {
  const started = await call("/api/v1/internal/code-runs", START, { sessionRepo: "ada/app", env: USER_ENV, userToken: await userTokenRow("2026-12-16T08:00:00Z") });
  assert.equal(started.json.data?.githubToken, "ghs_installation");
});

test("Code model prices equal services/ai MODEL_MICRO_PER_1M", () => {
  const python = readFileSync(new URL("../../ai/src/app/domain/entities/ai_usage.py", import.meta.url), "utf8");
  for (const [model, [input, output]] of CODE_MODEL_MICRO_PER_1M) {
    const match = new RegExp(String.raw`"${model.replaceAll(".", String.raw`\.`)}": \(([\d_]+), ([\d_]+)\)`).exec(python);
    assert.ok(match, `${model} has no price in ai_usage.py`);
    assert.equal(BigInt(match[1].replaceAll("_", "")), input, model);
    assert.equal(BigInt(match[2].replaceAll("_", "")), output, model);
  }
  assert.equal(codeRunCostMicro("no/model", { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 }), null);
  assert.equal(codeRunCostMicro("openai/gpt-6-luna", { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }), 1n);
  assert.equal(containerCostMicro(1000), 36n);
  assert.equal(containerCostMicro(1000, "standard-2"), 36n);
  assert.equal(containerCostMicro(1000, "standard-1"), 21n);
  assert.equal(containerCostMicro(100_000, "standard-1"), 2056n);
  assert.equal(containerCostMicro(1000, "lite"), null);
  assert.equal(containerCostMicro(-5), 0n);
  assert.equal(containerCostMicro(5 * 3_600_000), containerCostMicro(30 * 60_000));
});
