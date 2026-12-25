// GitHub App user authorization: authorize, the code callback, status, refresh, revoke on disconnect,
// and the installation's repository list. No token may reach a response, a redirect or a log.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { bytesToBase64, decryptAes, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { revokeGithubGrant, userAccessToken } from "../src/github-user.ts";
import { USER, ctxFor, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-07T00:00:00Z");
const STATE = "state-1";
const CLIENT_SECRET = "github-app-client-secret-value";
const ACCESS = "ghu_AccessTokenABCDEFGHIJKLMNOPQRSTUVWXYZ01";
const REFRESH = "ghr_RefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0";
const FRESH = "ghu_FreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123";
const ENC_KEY = "token-encryption-key-for-tests";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ENV: CoreEnv = {
  APP_ENV: "production",
  GITHUB_APP_ID: "123",
  GITHUB_APP_SLUG: "push-projects",
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  GITHUB_APP_CLIENT_ID: "Iv1.client",
  GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
  TOKEN_ENCRYPTION_KEY: ENC_KEY,
};
const AUTH = { authorization: "Bearer t" };
const IDEM = "00000000-0000-4000-8000-000000000001";
const SECRETS = [ACCESS, REFRESH, FRESH, CLIENT_SECRET, "ghs_installation"];

interface Fetched {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

interface World {
  installed?: boolean;
  token?: Row | null;
  exchange?: Response;
  refresh?: Response;
  revoke?: Response | Error;
  pages?: Array<Array<Row>>;
}

const sealed = async (text: string): Promise<{ ct: string; nonce: string }> => {
  const out = await encryptAes(await masterKey(ENC_KEY), text, USER, "github_user");
  return { ct: bytesToBase64(out.ciphertext), nonce: bytesToBase64(out.nonce) };
};

const opened = async (ct: unknown, nonce: unknown): Promise<string> =>
  decryptAes(await masterKey(ENC_KEY), Uint8Array.from(atob(String(ct)), (c) => c.charCodeAt(0)), Uint8Array.from(atob(String(nonce)), (c) => c.charCodeAt(0)), USER, "github_user");

/** A stored token row as the SELECT returns it: ciphertexts in base64. */
const tokenRow = async (over: { accessExpiresAt?: string | null; refreshExpiresAt?: string | null; refresh?: boolean } = {}): Promise<Row> => {
  const access = await sealed(ACCESS);
  const refresh = over.refresh === false ? null : await sealed(REFRESH);
  return {
    github_login: "ada-gh",
    access_ciphertext: access.ct, access_nonce: access.nonce,
    access_expires_at: over.accessExpiresAt === undefined ? "2026-12-07T08:00:00Z" : over.accessExpiresAt,
    refresh_ciphertext: refresh?.ct ?? null, refresh_nonce: refresh?.nonce ?? null,
    refresh_expires_at: over.refreshExpiresAt === undefined ? "2027-06-01T00:00:00Z" : over.refreshExpiresAt,
  };
};

const answer = (world: World) => (sql: string): Array<Row> | null => {
  if (sql.startsWith("DELETE FROM oauth_states")) {return [{ state: STATE, expires_at: "2099-01-01T00:00:00Z", user_id: USER, purpose: "GITHUB_APP" }];}
  if (sql.startsWith("SELECT installation_id")) {
    return world.installed === false ? [] : [{ installation_id: 42, account_login: "ada", created_at: "2026-12-01T00:00:00Z" }];
  }
  if (sql.startsWith("SELECT github_login")) {return world.token ? [world.token] : [];}
  return null;
};

const fetcher = (world: World, fetched: Array<Fetched>) => async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method ?? "GET";
  fetched.push({ url, method, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" });
  if (url === "https://github.com/login/oauth/access_token") {
    const grant: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
    const refreshing = typeof grant === "object" && grant !== null && "grant_type" in grant;
    const fallback = Response.json(refreshing
      ? { access_token: FRESH, expires_in: 28_800, refresh_token: "ghr_NewRefreshABCDEFGHIJKLMNOPQRSTUVWXYZ012", refresh_token_expires_in: 15_811_200 }
      : { access_token: ACCESS, expires_in: 28_800, refresh_token: REFRESH, refresh_token_expires_in: 15_811_200, token_type: "bearer" });
    return ((refreshing ? world.refresh : world.exchange) ?? fallback).clone();
  }
  if (url === "https://api.github.com/user") {return Response.json({ login: "ada-gh" });}
  if (url.startsWith("https://api.github.com/applications/")) {
    if (world.revoke instanceof Error) {throw world.revoke;}
    return world.revoke ?? new Response(null, { status: 204 });
  }
  if (url.endsWith("/access_tokens")) {return Response.json({ token: "ghs_installation" });}
  if (url.startsWith("https://api.github.com/app/installations/")) {return Response.json({ account: { login: "ada" } });}
  if (url.startsWith("https://api.github.com/installation/repositories")) {
    const page = Number(new URL(url).searchParams.get("page"));
    return Response.json({ total_count: 0, repositories: world.pages?.[page - 1] ?? [] });
  }
  return new Response("not found", { status: 404 });
};

const run = async (request: Request, world: World = {}, env: CoreEnv = ENV) => {
  const db = recorder(answer(world));
  const fetched: Array<Fetched> = [];
  const logged: Array<string> = [];
  const original = console.error;
  console.error = (...args: Array<unknown>) => { logged.push(JSON.stringify(args)); };
  try {
    const res = await handle(request, env, { query: db.query, now: () => NOW, fetch: fetcher(world, fetched) });
    const text = await res.clone().text();
    const leaked = SECRETS.filter((secret) => text.includes(secret) || (res.headers.get("location") ?? "").includes(secret) || logged.some((line) => line.includes(secret)));
    assert.deepEqual(leaked, [], "a token reached the response, the redirect or a log");
    return { res, calls: db.calls, fetched };
  } finally {
    console.error = original;
  }
};

const status = (world: World) => run(new Request("https://core.example/api/v1/integrations/github", { headers: AUTH }), world);
const callback = (query: string, world: World = {}) => run(new Request(`https://core.example/api/v1/integrations/github/app/callback?state=${STATE}${query}`), world);
const authorize = (world: World, env?: CoreEnv) => run(new Request("https://core.example/api/v1/integrations/github/authorize", {
  method: "POST", headers: { ...AUTH, "idempotency-key": IDEM },
}), world, env);

test("status reports userAuthorized while the access token or its refresh token is live, and the GitHub login", async () => {
  const live = await status({ token: await tokenRow() });
  const data: { userAuthorized: boolean; userLogin: string | null } = (await live.res.json()).data;
  assert.deepEqual([data.userAuthorized, data.userLogin], [true, "ada-gh"]);
  const refreshable = await status({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z" }) });
  assert.equal((await refreshable.res.json()).data.userAuthorized, true);
  const lapsed = await status({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z", refreshExpiresAt: "2026-12-06T00:00:00Z" }) });
  assert.equal((await lapsed.res.json()).data.userAuthorized, false);
  const noRefresh = await status({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z", refresh: false }) });
  assert.equal((await noRefresh.res.json()).data.userAuthorized, false);
  const neverExpires = await status({ token: await tokenRow({ accessExpiresAt: null, refresh: false }) });
  assert.equal((await neverExpires.res.json()).data.userAuthorized, true);
  const uninstalled = await status({ installed: false, token: await tokenRow() });
  assert.deepEqual((await uninstalled.res.json()).data, {
    enabled: true, connected: false, installationId: null, accountLogin: null, connectedAt: null, userAuthorized: false, userLogin: null,
  });
  assert.equal(live.fetched.length, 0);
});

test("authorize needs an installation and returns the GitHub authorize url with a 10 minute state", async () => {
  const { res, calls } = await authorize({});
  assert.equal(res.status, 200);
  const body: { data: { authorizeUrl: string; state: string; expiresAt: string } } = await res.json();
  assert.deepEqual(Object.keys(body.data).sort(), ["authorizeUrl", "expiresAt", "state"]);
  const url = new URL(body.data.authorizeUrl);
  assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: "Iv1.client", state: body.data.state, redirect_uri: "https://core.example/api/v1/integrations/github/app/callback",
  });
  assert.equal(body.data.expiresAt, "2026-12-07T00:10:00Z");
  const insert = calls.find((call) => call.sql.startsWith("INSERT INTO oauth_states"));
  assert.deepEqual(insert?.params, [body.data.state, "2026-12-07T00:10:00Z", "2026-12-07T00:00:00Z", USER]);

  const unconnected = await authorize({ installed: false });
  assert.equal(unconnected.res.status, 409);
  assert.equal((await unconnected.res.json()).error.code, "GITHUB_NOT_CONNECTED");
  assert.equal(unconnected.calls.some((call) => call.sql.startsWith("INSERT INTO oauth_states")), false);

  const unconfigured = await authorize({}, { ...ENV, GITHUB_APP_CLIENT_SECRET: "" });
  assert.equal(unconfigured.res.status, 503);
});

test("callback with a code stores both tokens sealed, the expiries and the login, and redirects authorized", async () => {
  const { res, calls, fetched } = await callback("&code=abc");
  assert.equal(res.headers.get("location"), `push://integrations/github/callback?status=authorized&state=${STATE}`);
  const exchange = fetched.find((item) => item.url === "https://github.com/login/oauth/access_token");
  assert.deepEqual(JSON.parse(exchange?.body ?? "{}"), { client_id: "Iv1.client", client_secret: CLIENT_SECRET, code: "abc" });
  assert.equal(fetched.find((item) => item.url === "https://api.github.com/user")?.headers.get("authorization"), `Bearer ${ACCESS}`);
  const upsert = calls.find((call) => call.sql.startsWith("INSERT INTO github_user_tokens"));
  assert.ok(upsert);
  assert.equal(JSON.stringify(upsert.params).includes(ACCESS) || JSON.stringify(upsert.params).includes(REFRESH), false);
  const [user, login, accessCt, accessNonce, accessExpires, refreshCt, refreshNonce, refreshExpires] = upsert.params;
  assert.deepEqual([user, login, accessExpires, refreshExpires], [USER, "ada-gh", "2026-12-07T08:00:00Z", "2027-06-08T00:00:00Z"]);
  assert.equal(await opened(accessCt, accessNonce), ACCESS);
  assert.equal(await opened(refreshCt, refreshNonce), REFRESH);
  assert.equal(calls.some((call) => call.sql.startsWith("INSERT INTO github_installations")), false);
});

test("an install that also authorized the user stores both and redirects connected", async () => {
  const { res, calls } = await callback("&installation_id=42&setup_action=install&code=abc");
  assert.equal(res.headers.get("location"), `push://integrations/github/callback?status=connected&state=${STATE}`);
  assert.ok(calls.some((call) => call.sql.startsWith("INSERT INTO github_installations")));
  assert.ok(calls.some((call) => call.sql.startsWith("INSERT INTO github_user_tokens")));
  // The install stands when the code does not.
  const refused = await callback("&installation_id=42&setup_action=install&code=bad", { exchange: Response.json({ error: "bad_verification_code" }) });
  assert.equal(refused.res.headers.get("location"), `push://integrations/github/callback?status=connected&state=${STATE}`);
  assert.equal(refused.calls.some((call) => call.sql.startsWith("INSERT INTO github_user_tokens")), false);
});

test("callback failures redirect with status=error, a reason and the state, and store no token", async () => {
  const cases: Array<[string, World, string]> = [
    ["&code=bad", { exchange: Response.json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." }) }, "exchange_failed"],
    ["&code=abc", { exchange: new Response("down", { status: 502 }) }, "exchange_failed"],
    ["&error=access_denied&error_description=denied", {}, "authorization_denied"],
  ];
  for (const [query, world, reason] of cases) {
    const { res, calls } = await callback(query, world);
    assert.equal(res.headers.get("location"), `push://integrations/github/callback?status=error&reason=${reason}&state=${STATE}`, query);
    assert.equal(calls.some((call) => call.sql.startsWith("INSERT INTO github_user_tokens")), false, query);
  }
  const db = recorder(answer({}));
  const unconfigured = await handle(new Request(`https://core.example/api/v1/integrations/github/app/callback?state=${STATE}&code=abc`), { ...ENV, TOKEN_ENCRYPTION_KEY: "" }, {
    query: db.query, now: () => NOW, fetch: fetcher({}, []),
  });
  assert.equal(unconfigured.headers.get("location"), `push://integrations/github/callback?status=error&reason=not_configured&state=${STATE}`);
});

test("disconnect revokes the user token at GitHub, deletes it, then marks the installation disconnected", async () => {
  const { res, calls, fetched } = await run(new Request("https://core.example/api/v1/integrations/github", { method: "DELETE", headers: AUTH }), { token: await tokenRow() });
  assert.equal(res.status, 204);
  const revoke = fetched.find((item) => item.url === "https://api.github.com/applications/Iv1.client/token");
  assert.equal(revoke?.method, "DELETE");
  assert.equal(revoke?.headers.get("authorization"), `Basic ${btoa(`Iv1.client:${CLIENT_SECRET}`)}`);
  assert.deepEqual(JSON.parse(revoke?.body ?? "{}"), { access_token: ACCESS });
  const order = calls.map((call) => call.sql).filter((sql) => sql.startsWith("DELETE FROM github_user_tokens") || sql.startsWith("UPDATE github_installations SET deleted_at"));
  assert.deepEqual(order.map((sql) => sql.split(" ")[0]), ["DELETE", "UPDATE"]);

  for (const revokeFails of [new Response("no", { status: 500 }), new Error("network down")]) {
    const failed = await run(new Request("https://core.example/api/v1/integrations/github", { method: "DELETE", headers: AUTH }), { token: await tokenRow(), revoke: revokeFails });
    assert.equal(failed.res.status, 204);
    assert.ok(failed.calls.some((call) => call.sql.startsWith("DELETE FROM github_user_tokens WHERE user_id = $1")));
    assert.ok(failed.calls.some((call) => call.sql.startsWith("UPDATE github_installations SET deleted_at")));
  }

  const without = await run(new Request("https://core.example/api/v1/integrations/github", { method: "DELETE", headers: AUTH }), {});
  assert.equal(without.res.status, 204);
  assert.equal(without.fetched.length, 0);
});

const repos = (world: World) => run(new Request("https://core.example/api/v1/integrations/github/repos", { headers: AUTH }), world);
const repoPage = (count: number, offset = 0): Array<Row> =>
  Array.from({ length: count }, (_, i) => ({ full_name: `ada/r${offset + i}`, private: i % 2 === 0, default_branch: "main", owner: { login: "ada" } }));

test("repos lists what the installation reaches with a metadata-only token, page by page", async () => {
  const { res, fetched } = await repos({ pages: [repoPage(100), repoPage(1, 100)] });
  assert.equal(res.status, 200);
  const body: { data: Array<{ fullName: string; private: boolean; defaultBranch: string }> } = await res.json();
  assert.equal(body.data.length, 101);
  assert.deepEqual(body.data[0], { fullName: "ada/r0", private: true, defaultBranch: "main" });
  const minted = fetched.find((item) => item.url.endsWith("/access_tokens"));
  assert.deepEqual(JSON.parse(minted?.body ?? "{}"), { permissions: { metadata: "read" } });
  const listed = fetched.filter((item) => item.url.startsWith("https://api.github.com/installation/repositories"));
  assert.deepEqual(listed.map((item) => item.url), [
    "https://api.github.com/installation/repositories?per_page=100&page=1",
    "https://api.github.com/installation/repositories?per_page=100&page=2",
  ]);
  assert.equal(listed[0]?.headers.get("authorization"), "Bearer ghs_installation");

  const capped = await repos({ pages: Array.from({ length: 12 }, (_, page) => repoPage(100, page * 100)) });
  assert.equal((await capped.res.json()).data.length, 1000);

  const unconnected = await repos({ installed: false });
  assert.equal(unconnected.res.status, 409);
  assert.equal((await unconnected.res.json()).error.code, "GITHUB_NOT_CONNECTED");
});

const tokenFor = async (world: World, env: CoreEnv = ENV) => {
  const db = recorder(answer(world));
  const fetched: Array<Fetched> = [];
  const token = await userAccessToken(ctxFor({ query: db.query, now: () => NOW, fetch: fetcher(world, fetched) }, env, NOW), USER);
  return { token, calls: db.calls, fetched };
};

test("the user token is used while live, refreshed when about to expire, and dropped when GitHub refuses the refresh", async () => {
  const live = await tokenFor({ token: await tokenRow() });
  assert.equal(live.token, ACCESS);
  assert.equal(live.fetched.length, 0);

  const expiring = await tokenFor({ token: await tokenRow({ accessExpiresAt: "2026-12-07T00:00:30Z" }) });
  assert.equal(expiring.token, FRESH);
  const refresh = expiring.fetched.find((item) => item.url === "https://github.com/login/oauth/access_token");
  assert.deepEqual(JSON.parse(refresh?.body ?? "{}"), { client_id: "Iv1.client", client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH });
  const saved = expiring.calls.find((call) => call.sql.startsWith("UPDATE github_user_tokens"));
  assert.equal(await opened(saved?.params[1], saved?.params[2]), FRESH);

  const refused = await tokenFor({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z" }), refresh: Response.json({ error: "bad_refresh_token" }) });
  assert.equal(refused.token, null);
  const stale = refused.calls.find((call) => call.sql.startsWith("DELETE FROM github_user_tokens"));
  assert.ok(stale?.sql.includes("refresh_ciphertext = decode($2, 'base64')"));

  const outage = await tokenFor({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z" }), refresh: new Response("down", { status: 503 }) });
  assert.equal(outage.token, null);
  assert.equal(outage.calls.some((call) => call.sql.startsWith("DELETE FROM github_user_tokens")), false);

  const lapsed = await tokenFor({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z", refreshExpiresAt: "2026-12-06T00:00:00Z" }) });
  assert.equal(lapsed.token, null);
  assert.equal(lapsed.fetched.length, 0);
  assert.ok(lapsed.calls.some((call) => call.sql.startsWith("DELETE FROM github_user_tokens WHERE user_id = $1")));

  const unconfigured = await tokenFor({ token: await tokenRow() }, { ...ENV, GITHUB_APP_CLIENT_SECRET: "" });
  assert.equal(unconfigured.token, null);
  assert.equal((await tokenFor({})).token, null);
});

test("an answer that is not a JSON object decides nothing about the grant", async () => {
  for (const unreadable of [new Response("<html>"), Response.json(["x"])]) {
    const refreshed = await tokenFor({ token: await tokenRow({ accessExpiresAt: "2026-12-06T00:00:00Z" }), refresh: unreadable });
    assert.equal(refreshed.token, null);
    assert.equal(refreshed.calls.some((call) => call.sql.startsWith("DELETE FROM github_user_tokens")), false);
  }
  const ctx = ctxFor({ query: recorder().query, now: () => NOW, fetch: fetcher({ refresh: new Response("<html>") }, []) }, ENV, NOW);
  // False keeps the revocation queued.
  assert.equal(await revokeGithubGrant(ctx, "ghr_stored", async () => {}), false);
});
