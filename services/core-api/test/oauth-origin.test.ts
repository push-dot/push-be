import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { CoreEnv } from "../src/handler.ts";
import { callbackOrigin } from "../src/oauth-origin.ts";
import type { Ctx } from "../src/types.ts";
import { ctxFor, parseJson, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const MASTER = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

test("callbackOrigin falls back to the request origin and trims a configured HTTPS origin", async () => {
  const { query } = recorder();
  const ctx = ctxFor({ query }, { APP_ENV: "production" }, NOW);
  assert.equal(callbackOrigin(ctx, "google"), "https://core.example");
  ctx.env = { APP_ENV: "production", OAUTH_CALLBACK_ORIGIN: "  https://staging.example/ " };
  assert.equal(callbackOrigin(ctx, "google"), "https://staging.example");
  ctx.env = { APP_ENV: "production", OAUTH_CALLBACK_ORIGIN: "http://staging.example" };
  assert.equal(callbackOrigin(ctx, "google"), "https://core.example");
});

const SERVICES = ["google", "notion", "github_app", "github_login", "apple"] as const;

test("only a listed service uses the configured origin, and unset means google", () => {
  const { query } = recorder();
  const originOf = (service: (typeof SERVICES)[number], list?: string): string => callbackOrigin(
    ctxFor({ query }, { APP_ENV: "production", OAUTH_CALLBACK_ORIGIN: "https://own.example", OAUTH_CALLBACK_SERVICES: list }, NOW), service);
  for (const service of SERVICES) {
    assert.equal(originOf(service, service), "https://own.example");
    assert.equal(originOf(service, ` other , ${service} `), "https://own.example");
    assert.equal(originOf(service, SERVICES.filter((name) => name !== service).join(",")), "https://core.example");
    assert.equal(originOf(service, ""), "https://core.example");
    assert.equal(originOf(service), service === "google" ? "https://own.example" : "https://core.example");
  }
});

test("google connect builds its callback on the configured origin", async () => {
  const { googleConnect } = await import("../src/routes/google-account.ts");
  const { query } = recorder();
  const ctx = ctxFor({ query }, {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    GOOGLE_CALENDAR_ENABLED: "true",
    TOKEN_ENCRYPTION_KEY: MASTER,
    OAUTH_CALLBACK_ORIGIN: "https://staging.example/",
  }, NOW);
  ctx.request = new Request("https://core.example/api/v1/integrations/google/connect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ codeChallenge: "x".repeat(43), codeChallengeMethod: "S256", redirectUri: "push://integrations/google/callback" }),
  });
  ctx.url = new URL(ctx.request.url);
  const body = parseJson<{ data: { authorizationUrl: string } }>(await (await googleConnect(ctx)).text());
  assert.equal(new URL(body.data.authorizationUrl).searchParams.get("redirect_uri"), "https://staging.example/api/v1/integrations/google/callback");
});

test("notion connect keeps its callback on the host of the request when notion is not listed", async () => {
  const { notionConnect } = await import("../src/routes/notion.ts");
  const { query } = recorder();
  const ctx = ctxFor({ query }, {
    APP_ENV: "production",
    NOTION_ENABLED: "true",
    NOTION_CLIENT_ID: "c",
    NOTION_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER,
    OAUTH_CALLBACK_ORIGIN: "https://staging.example",
  }, NOW);
  ctx.request = new Request("https://core.example/api/v1/integrations/notion/connect", { method: "POST" });
  ctx.url = new URL(ctx.request.url);
  const body = parseJson<{ data: { authorizationUrl: string } }>(await (await notionConnect(ctx)).text());
  assert.equal(new URL(body.data.authorizationUrl).searchParams.get("redirect_uri"), "https://core.example/api/v1/integrations/notion/callback");
});

test("by default only Google login moves its callback to the configured origin", async () => {
  const { oauthStart } = await import("../src/routes/auth-oauth.ts");
  const env = {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "g",
    GOOGLE_CLIENT_SECRET: "s",
    GITHUB_CLIENT_ID: "h",
    GITHUB_CLIENT_SECRET: "s",
    OAUTH_REDIRECT_ORIGINS: "https://app.example",
    OAUTH_CALLBACK_ORIGIN: "https://staging.example",
  };
  const callbackFor = async (provider: string): Promise<string> => {
    const { query } = recorder();
    const ctx = ctxFor({ query }, env, NOW);
    ctx.request = new Request(`https://core.example/api/v1/auth/${provider}/start?codeChallenge=x&codeChallengeMethod=S256&redirectUri=${encodeURIComponent("https://app.example/auth/callback")}`);
    ctx.url = new URL(ctx.request.url);
    const body = parseJson<{ data: { authorizationUrl: string } }>(await (await oauthStart(ctx)).text());
    return new URL(body.data.authorizationUrl).searchParams.get("redirect_uri") ?? "";
  };
  assert.equal(await callbackFor("google"), "https://staging.example/api/v1/auth/google/callback");
  assert.equal(await callbackFor("github"), "https://core.example/api/v1/auth/github/callback");
});

const APP = "push://integrations";
const FLOW_ENV: CoreEnv = {
  APP_ENV: "production",
  GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_DRIVE_ENABLED: "true",
  NOTION_ENABLED: "true", NOTION_CLIENT_ID: "n", NOTION_CLIENT_SECRET: "s",
  GITHUB_APP_CLIENT_ID: "a", GITHUB_APP_CLIENT_SECRET: "s",
  GITHUB_CLIENT_ID: "h", GITHUB_CLIENT_SECRET: "s",
  OAUTH_REDIRECT_ORIGINS: "https://app.example",
  TOKEN_ENCRYPTION_KEY: MASTER,
  OAUTH_CALLBACK_ORIGIN: "https://own.example",
};

type Handler = (ctx: Ctx) => Promise<Response>;
type Flow = { name: string; service: (typeof SERVICES)[number]; path: string; start: () => Promise<[Handler, Request]>; finish: () => Promise<Handler> };

const post = (path: string, body: unknown): Request =>
  new Request("https://core.example" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const loginStart = (provider: string): Request => new Request(
  `https://core.example/api/v1/auth/${provider}/start?codeChallenge=x&codeChallengeMethod=S256&redirectUri=${encodeURIComponent("https://app.example/auth/callback")}`);
const login = () => import("../src/routes/auth-oauth.ts");

const FLOWS: Array<Flow> = [
  {
    name: "google calendar", service: "google", path: "/api/v1/integrations/google/callback",
    start: async () => [(await import("../src/routes/google-account.ts")).googleConnect,
      post("/api/v1/integrations/google/connect", { codeChallenge: "x".repeat(43), codeChallengeMethod: "S256", redirectUri: `${APP}/google/callback` })],
    finish: async () => (await import("../src/routes/google-account.ts")).googleCallback,
  },
  {
    name: "google drive", service: "google", path: "/api/v1/integrations/drive/callback",
    start: async () => [(await import("../src/routes/drive.ts")).driveConnect,
      post("/api/v1/integrations/drive/connect", { codeChallenge: "x".repeat(43), redirectUri: `${APP}/drive/callback` })],
    finish: async () => (await import("../src/routes/drive.ts")).driveCallback,
  },
  {
    name: "notion", service: "notion", path: "/api/v1/integrations/notion/callback",
    start: async () => [(await import("../src/routes/notion.ts")).notionConnect,
      new Request("https://core.example/api/v1/integrations/notion/connect", { method: "POST" })],
    finish: async () => (await import("../src/routes/notion.ts")).notionCallback,
  },
  {
    name: "google sign-in", service: "google", path: "/api/v1/auth/google/callback",
    start: async () => [(await login()).oauthStart, loginStart("google")],
    finish: async () => (await login()).oauthCallback,
  },
  {
    name: "github sign-in", service: "github_login", path: "/api/v1/auth/github/callback",
    start: async () => [(await login()).oauthStart, loginStart("github")],
    finish: async () => (await login()).oauthCallback,
  },
  {
    name: "github app", service: "github_app", path: "/api/v1/integrations/github/app/callback",
    start: async () => [(await import("../src/routes/github.ts")).githubAuthorize,
      new Request("https://core.example/api/v1/integrations/github/authorize", { method: "POST" })],
    finish: async () => (await import("../src/routes/github.ts")).githubCallback,
  },
];

// The state row as the database keeps it between the two requests, and the body the token exchange sends.
const runFlow = async (flow: Flow, atStart: string, atCallback: string) => {
  let kept: Row = {};
  let sent = "";
  const { query } = recorder((sql, params) => {
    if (sql.startsWith("INSERT INTO oauth_states")) {
      const columns = sql.slice(sql.indexOf("(") + 1, sql.indexOf(")")).split(", ");
      const values = sql.slice(sql.lastIndexOf("VALUES (") + 8, sql.lastIndexOf(")")).split(",").map((value) => value.trim());
      kept = parseJson<Row>(JSON.stringify(Object.fromEntries(columns.map((column, i) => {
        const value = values[i] ?? "";
        return [column, value.startsWith("$") ? params[Number(value.slice(1)) - 1] : value.replaceAll("'", "")];
      }))));
      return [];
    }
    if (sql.startsWith("DELETE FROM oauth_states")) {return [kept];}
    if (sql.includes("FROM github_installations")) {return [{ installation_id: "1" }];}
    return null;
  });
  const fetchImpl: typeof fetch = async (_input, init) => {
    sent = String(init?.body ?? "");
    return new Response("{}", { status: 400 });
  };
  const at = async (handler: Handler, request: Request, services: string): Promise<Response> => {
    const ctx = ctxFor({ query, fetch: fetchImpl }, { ...FLOW_ENV, OAUTH_CALLBACK_SERVICES: services }, NOW);
    ctx.request = request;
    ctx.url = new URL(request.url);
    return handler(ctx);
  };
  const [start, request] = await flow.start();
  const answer = parseJson<{ data: { authorizationUrl?: string; authorizeUrl?: string } }>(await (await at(start, request, atStart)).text()).data;
  const asked = new URL(answer.authorizationUrl ?? answer.authorizeUrl ?? "").searchParams.get("redirect_uri") ?? "";
  const back = new Request(`${asked}?code=c&state=${encodeURIComponent(String(kept.state))}&picked_file_ids=abcdefghij1234567890`);
  await at(await flow.finish(), back, atCallback);
  const exchanged = sent.startsWith("{") ? parseJson<{ redirect_uri?: string; code?: string }>(sent)
    : Object.fromEntries(new URLSearchParams(sent));
  return { asked, exchanged };
};

for (const flow of FLOWS) {
  // The GitHub App exchange names no address: GitHub then takes the one of the authorization.
  const sends = (address: string): string | undefined => (flow.service === "github_app" ? undefined : address);
  test(`${flow.name}: start and exchange use one address, also across the switch`, async () => {
    const onRequestHost = "https://core.example" + flow.path;
    const onOwnHost = "https://own.example" + flow.path;
    for (const [atStart, atCallback, address] of [
      [flow.service, flow.service, onOwnHost], ["", "", onRequestHost], ["", flow.service, onRequestHost], [flow.service, "", onOwnHost],
    ]) {
      const { asked, exchanged } = await runFlow(flow, atStart, atCallback);
      assert.equal(asked, address);
      assert.equal(exchanged.code, "c");
      assert.equal(exchanged.redirect_uri, sends(address));
    }
  });
}

test("the settings of production and staging send the GitHub authorization to the API host, and sign-in stays", async () => {
  const { githubAuthorize } = await import("../src/routes/github.ts");
  const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const listed = [...config.matchAll(/"OAUTH_CALLBACK_SERVICES": "([^"]*)"/g)].map((found) => found[1] ?? "");
  const hosts = [...config.matchAll(/"OAUTH_CALLBACK_ORIGIN": "([^"]*)"/g)].map((found) => found[1] ?? "");
  assert.equal(listed.length, 2);
  for (const [i, services] of listed.entries()) {
    const { query } = recorder((sql) => (sql.includes("FROM github_installations") ? [{ installation_id: "1" }] : null));
    const ctx = ctxFor({ query }, { ...FLOW_ENV, OAUTH_CALLBACK_ORIGIN: hosts[i], OAUTH_CALLBACK_SERVICES: services }, NOW);
    ctx.request = new Request("https://core.example/api/v1/integrations/github/authorize", { method: "POST" });
    ctx.url = new URL(ctx.request.url);
    const body = parseJson<{ data: { authorizeUrl: string } }>(await (await githubAuthorize(ctx)).text());
    assert.equal(new URL(body.data.authorizeUrl).searchParams.get("redirect_uri"), `${hosts[i]}/api/v1/integrations/github/app/callback`);
    assert.equal(callbackOrigin(ctx, "github_login"), "https://core.example");
  }
});
