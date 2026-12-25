// Sign-in may return to each web host that wrangler.jsonc names for production, and only to its /auth/callback.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { oauthStart } from "../src/routes/auth-oauth.ts";
import { ctxFor, recorder } from "../test-support/recorder.ts";

const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const origins = /"OAUTH_REDIRECT_ORIGINS": "([^"]*)"/.exec(config.slice(0, config.indexOf('"env"')))?.[1] ?? "";
const HOSTS = ["push-fo-web.youngjoon568.workers.dev", "push.devcyjoon.tech", "personal.push.devcyjoon.tech", "company.push.devcyjoon.tech"];

const staging = /"OAUTH_REDIRECT_ORIGINS": "([^"]*)"/.exec(config.slice(config.indexOf('"env"')))?.[1] ?? "";

const start = async (redirect: string, allowed = origins): Promise<number> => {
  const env = { APP_ENV: "production", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", OAUTH_REDIRECT_ORIGINS: allowed };
  const ctx = ctxFor({ query: recorder().query }, env, new Date("2026-12-26T00:00:00Z"));
  ctx.request = new Request(`https://core.example/api/v1/auth/google/start?codeChallenge=x&codeChallengeMethod=S256&redirectUri=${encodeURIComponent(redirect)}`);
  ctx.url = new URL(ctx.request.url);
  try {
    return (await oauthStart(ctx)).status;
  } catch (error) {
    if (error instanceof HttpError) {return error.status;}
    throw error;
  }
};

test("the staging list takes /auth/callback of the two test server hosts; the production list refuses them", async () => {
  for (const host of ["personal.staging.push.devcyjoon.tech", "company.staging.push.devcyjoon.tech"]) {
    assert.equal(await start(`https://${host}/auth/callback`, staging), 200, host);
    assert.equal(await start(`https://${host}/auth/callback`), 400, host);
  }
});

test("sign-in start takes /auth/callback of the four production hosts and nothing else of them", async () => {
  for (const host of HOSTS) {
    assert.equal(await start(`https://${host}/auth/callback`), 200, host);
    assert.equal(await start(`https://${host}/auth/other`), 400, host);
  }
  assert.equal(await start("https://other.push.devcyjoon.tech/auth/callback"), 400);
  assert.equal(await start("https://personal.push.devcyjoon.tech.example.com/auth/callback"), 400);
});
