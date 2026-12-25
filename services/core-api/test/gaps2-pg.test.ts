// Money, permission and clean-up paths that had no test (test-gaps-2.md). Real Postgres (BILLING_PG_URL); outside services are fakes.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { endOlderGoogle, retryRevocations } from "../src/oauth-revocations.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []): Promise<Array<Row>> => (await db!.pg.query(text, params)).rows;

/** A request nobody is signed in for. */
const open = async (method: string, path: string, body: unknown, env: CoreEnv, extra: Partial<Deps> = {}): Promise<Response> => {
  resetLimits();
  return handle(new Request("https://core.example" + path, {
    method, headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { APP_ENV: "production", ...env }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), ...extra });
};

const challengeOf = async (verifier: string): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");

const exchangeCode = async (userId: string | null): Promise<{ code: string; codeVerifier: string }> => {
  const code = crypto.randomUUID();
  const codeVerifier = "v".repeat(43);
  await sql("INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, provider) VALUES ($1, $2, $3, now() + interval '5 minutes', '')",
    [code, userId, await challengeOf(codeVerifier)]);
  return { code, codeVerifier };
};

test("a sign-in code without a provider signs in the account it was made for", skip, async () => {
  const user = await db!.person("FREE");
  const res = await open("POST", "/api/v1/auth/exchange", await exchangeCode(user.id), {});
  assert.equal(res.status, 200, await res.clone().text());
  const sessions = await sql("SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1", [user.id]);
  assert.equal(sessions[0].n, 1);
});

test("a sign-in code with neither a provider nor an account signs nobody in", skip, async () => {
  const res = await open("POST", "/api/v1/auth/exchange", await exchangeCode(null), {});
  const body: { error: { code: string } } = await res.json();
  assert.deepEqual([res.status, body.error.code], [400, "EMAIL_NOT_VERIFIED"]);
});

test("a GitHub sign-in whose email list cannot be read carries no verified email", skip, async () => {
  const state = crypto.randomUUID();
  await sql("INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, expires_at, final_uri) VALUES ($1, 'github', 'c', 'https://core.example/cb', now() + interval '5 minutes', 'push://auth/callback')", [state]);
  const subject = crypto.randomUUID();
  const github: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/user/emails")) {throw new Error("github down");}
    return Response.json(url.includes("access_token") ? { access_token: "t" } : { id: subject, login: "ada" });
  };
  const res = await open("GET", `/api/v1/auth/github/callback?code=x&state=${state}`, undefined,
    { GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret" }, { fetch: github });
  const code = new URL(res.headers.get("location") ?? "").searchParams.get("code");
  assert.ok(code, `${res.status} ${res.headers.get("location")}`);
  const kept = await sql("SELECT email, email_verified FROM exchange_codes WHERE code = $1", [code]);
  assert.deepEqual([kept[0].email, kept[0].email_verified], [null, false]);
});

test("an invite accepted while the person joins another company is refused as already a member", skip, async () => {
  const boss = await db!.employer("invite co", `${crypto.randomUUID()}@invite.test`);
  const other = await db!.employer("other co", `${crypto.randomUUID()}@invite.test`);
  const invited = { ...await db!.person("FREE"), companyId: boss.companyId };
  const email = `${crypto.randomUUID()}@invite.test`;
  await sql("UPDATE users SET email = $2 WHERE id = $1", [invited.id, email]);
  const token = crypto.randomUUID().replaceAll("-", "");
  await sql("INSERT INTO company_invites (id, company_id, email, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 day')",
    [crypto.randomUUID(), boss.companyId, email, await sha256Hex(token)]);
  let answer: ReturnType<BotsPg["call"]> | undefined;
  // The other membership is written but not committed: the accept does not see it, and its insert waits on it.
  await db!.pg.transaction!(async (q) => {
    await q("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [other.companyId, invited.id]);
    answer = db!.call(invited, "POST", `/companies/invites/${token}/accept`);
    for (let tries = 0; Number((await sql("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0].n) === 0; tries += 1) {
      assert.ok(tries < 200, "the accept never waited");
      await new Promise((resolve) => { setTimeout(resolve, 25); });
    }
  });
  const res = await answer!;
  assert.deepEqual([res.status, res.error?.details.reason], [409, "ALREADY_MEMBER"]);
});

test("an agreement withdrawn while the company checks the key saves no key", skip, async () => {
  const env = { OWN_CODE_KEYS_ENABLED: "true", VAULT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") };
  const user = await db!.person("PRO");
  assert.equal((await db!.call(user, "PUT", "/me/consents/connections/anthropic", { version: "1.0", language: "ko" }, {}, { env })).status, 200);
  const withdrawing: typeof fetch = async () => {
    await sql("UPDATE connection_consents SET withdrawn_at = now() WHERE user_id = $1", [user.id]);
    return new Response("{}", { status: 200 });
  };
  const res = await db!.call(user, "PUT", "/me/code-keys/ANTHROPIC", { key: `sk-ant-api03-${"a".repeat(40)}` }, { fetch: withdrawing }, { env });
  assert.equal(res.error?.code, "CONNECTION_CONSENT_REQUIRED");
  assert.equal((await sql("SELECT count(*)::int AS n FROM code_api_keys WHERE user_id = $1", [user.id]))[0].n, 0);
});

/** A waiting revocation that is the oldest in the table, so a run at DUE_AT sees it and no other test's row. */
const DUE_AT = new Date("2000-01-02T00:00:00Z");
const waiting = async (attempts: number): Promise<string> => {
  const user = await db!.person("FREE");
  const id = crypto.randomUUID();
  await sql("INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at) VALUES ($1, $2, 'google', ''::bytea, ''::bytea, $3, '2000-01-01')", [id, user.id, attempts]);
  return id;
};
const retry = (env: CoreEnv) => retryRevocations({ query: db!.pg.query }, env, DUE_AT);
const rowsOf = (id: string) => sql("SELECT attempts, next_attempt_at > '2000-01-02' AS later FROM oauth_revocations WHERE id = $1", [id]);

test("the 48th failed try drops the revocation", skip, async () => {
  const id = await waiting(47);
  await retry({ APP_ENV: "production" });
  assert.deepEqual(await rowsOf(id), []);
});

test("older Google grants that cannot be read do not fail the disconnect", async () => {
  const query: Query = async () => { throw new Error(`db down for ${DUE_AT.toISOString()}`); };
  await endOlderGoogle({ query }, { APP_ENV: "production" }, DUE_AT, crypto.randomUUID(), crypto.randomUUID());
});

const RUN = "0f3c2a1b-0000-4000-8000-000000000001";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const GITHUB_ENV: CoreEnv = {
  APP_ENV: "production", INTERNAL_API_SECRET: "s", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

const openPull = async (refusal: number): Promise<[number, string]> => {
  resetLimits();
  const query: Query = async (text) => {
    const rows = text.includes("FROM code_run_credits r JOIN code.code_sessions") ? [{ status: "SETTLED", repo_full_name: "ada/app" }]
      : text.includes("FROM github_installations") ? [{ installation_id: 7 }]
      : text.includes("AS consented_terms_version") ? [{ id: RUN, display_name: "a", created_at: "2026-01-01T00:00:00Z" }] : [];
    return { rows, rowCount: rows.length };
  };
  const github: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/access_tokens")) {return Response.json({ token: "t" });}
    if (url.includes("/pulls?state=open")) {return Response.json([]);}
    if (url.endsWith("/pulls") && init?.method === "POST") {return new Response("{}", { status: refusal });}
    return new Response("{}", { status: 404 });
  };
  const res = await handle(new Request(`https://core.internal/api/v1/internal/code-runs/${RUN}/pull-request`, {
    method: "POST", headers: { "content-type": "application/json", "x-push-internal-secret": "s", "x-push-act-as": RUN },
    body: JSON.stringify({ head: "push/code-0f3c2a1b", base: "main", title: "t", body: "b" }),
  }), GITHUB_ENV, { query, now: () => new Date(), fetch: github });
  const body: { error?: { code: string } } = await res.json();
  return [res.status, body.error?.code ?? ""];
};

test("a run for a repository name that walks out of its owner is refused", skip, async () => {
  const user = await db!.person("PRO");
  const res = await db!.call(user, "POST", "/internal/code-runs",
    { runId: crypto.randomUUID(), sessionId: crypto.randomUUID(), model: "anthropic/claude-sonnet-5-5", repoFullName: "ada/.." }, {},
    { env: { INTERNAL_API_SECRET: "s" }, headers: { "x-push-internal-secret": "s", "x-push-act-as": user.id } });
  assert.deepEqual([res.status, res.error?.details.field], [400, "repoFullName"]);
});

test("a pull request GitHub cannot find a repository for is 404", async () => {
  assert.deepEqual(await openPull(404), [404, "NOT_FOUND"]);
});

test("a pull request GitHub says exists, but does not list, is a GitHub error and not a success", async () => {
  assert.deepEqual(await openPull(422), [502, "GITHUB_API_ERROR"]);
});

const GOOGLE_ENV: CoreEnv = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", GOOGLE_GMAIL_BETA_ENABLED: "true" };
const NOTION_ENV: CoreEnv = { NOTION_ENABLED: "true", NOTION_CLIENT_ID: "id", NOTION_CLIENT_SECRET: "secret", TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };

test("a mail still reads when Google cannot be asked for its body", skip, async () => {
  const user = await db!.person("PRO");
  assert.equal((await db!.call(user, "PUT", "/me/consents/connections/calendar", { version: "1.0", language: "ko" }, {}, { env: GOOGLE_ENV })).status, 200);
  const id = crypto.randomUUID();
  await sql("INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce) VALUES ($1, ''::bytea, ''::bytea)", [user.id]);
  await sql("INSERT INTO google_messages (id, user_id, external_id, subject) VALUES ($1, $2, 'm1', 'hello')", [id, user.id]);
  const res = await db!.call(user, "GET", `/integrations/google/messages/${id}`, undefined, {}, { env: GOOGLE_ENV });
  assert.deepEqual([res.status, res.data.subject, res.data.bodyAvailable], [200, "hello", false]);
});

test("an event search of more than 200 characters is refused", skip, async () => {
  const user = await db!.person("PRO");
  const res = await db!.call(user, "GET", `/integrations/google/events?q=${"a".repeat(201)}`, undefined, {}, { env: GOOGLE_ENV });
  assert.equal(res.status, 400, res.error?.code);
});

test("more than 100 Notion pages cannot be chosen", skip, async () => {
  const user = await db!.person("PRO");
  const pageIds = Array.from({ length: 101 }, () => crypto.randomUUID());
  const res = await db!.call(user, "PUT", "/integrations/notion/pages", { pageIds }, {}, { env: NOTION_ENV });
  assert.equal(res.status, 400, res.error?.code);
});

test("a Notion callback whose token exchange cannot be made goes back to the app with the reason", skip, async () => {
  const user = await db!.person("PRO");
  const state = crypto.randomUUID();
  await sql("INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, expires_at, user_id, purpose) VALUES ($1, 'notion', 'c', 'https://core.example/cb', now() + interval '5 minutes', $2, 'NOTION')", [state, user.id]);
  const down: typeof fetch = async () => { throw new Error(`notion down for ${state}`); };
  const res = await open("GET", `/api/v1/integrations/notion/callback?code=x&state=${state}`, undefined, NOTION_ENV, { fetch: down });
  assert.equal(new URL(res.headers.get("location") ?? "").searchParams.get("reason"), "exchange_failed", String(res.status));
});
