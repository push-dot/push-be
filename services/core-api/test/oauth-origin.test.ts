import assert from "node:assert/strict";
import { test } from "node:test";

import { callbackOrigin } from "../src/oauth-origin.ts";
import { ctxFor, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const MASTER = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

test("callbackOrigin falls back to the request origin and trims a configured HTTPS origin", async () => {
  const { query } = recorder();
  const ctx = ctxFor({ query }, { APP_ENV: "production" }, NOW);
  assert.equal(callbackOrigin(ctx), "https://core.example");
  ctx.env = { APP_ENV: "production", OAUTH_CALLBACK_ORIGIN: "  https://staging.example/ " };
  assert.equal(callbackOrigin(ctx), "https://staging.example");
  ctx.env = { APP_ENV: "production", OAUTH_CALLBACK_ORIGIN: "http://staging.example" };
  assert.equal(callbackOrigin(ctx), "https://core.example");
});

test("google connect builds its callback on the configured origin", async () => {
  const { googleConnect } = await import("../src/routes/integrations.ts");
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

test("notion connect builds its callback on the configured origin", async () => {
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
  assert.equal(new URL(body.data.authorizationUrl).searchParams.get("redirect_uri"), "https://staging.example/api/v1/integrations/notion/callback");
});

test("only Google login moves its callback to the configured origin", async () => {
  const { oauthStart } = await import("../src/routes/auth.ts");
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
