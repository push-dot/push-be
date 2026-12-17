import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const ENV = { APP_ENV: "production", MANAGED_AI: "1", GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" } as CoreEnv;

const callback = async (accountType: "EMPLOYER" | "PERSONAL", userinfo: { email: string; hd?: string }) => {
  resetLimits();
  const inserts: Array<Array<unknown>> = [];
  const query: Deps["query"] = async (sql, params) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("FROM oauth_states")) {
      return {
        rows: [{
          state: "s1", provider: "google", code_challenge: "c", redirect_uri: "https://x/cb",
          final_uri: "https://web.example/auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: accountType,
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("INSERT INTO exchange_codes")) {inserts.push(params ?? []);}
    return { rows: [], rowCount: 1 };
  };
  const fetchImpl = async (input: RequestInfo | URL) =>
    String(input).includes("oauth2.googleapis.com/token")
      ? Response.json({ access_token: "ya29" })
      : Response.json({ sub: "g1", name: "Ada", email_verified: true, ...userinfo });
  const res = await handle(
    new Request("https://core.example/api/v1/auth/google/callback?code=abc&state=s1"),
    ENV,
    { query, now: () => NOW, fetch: fetchImpl },
  );
  return { status: res.status, location: res.headers.get("location") ?? "", inserts };
};

const BLOCKED = "https://web.example/auth/callback?error=EMPLOYER_WORKSPACE_REQUIRED&state=s1";

test("google employer with a workspace account gets an exchange code", async () => {
  const res = await callback("EMPLOYER", { email: "ada@acme.co.kr", hd: "acme.co.kr" });
  assert.equal(res.status, 302);
  assert.match(res.location, /^https:\/\/web\.example\/auth\/callback\?code=/);
  assert.equal(res.inserts.length, 1);
});

test("google employer with a personal gmail account is blocked", async () => {
  const res = await callback("EMPLOYER", { email: "ada@gmail.com" });
  assert.equal(res.status, 302);
  assert.equal(res.location, BLOCKED);
  assert.equal(res.inserts.length, 0);
});

test("google employer without hd is blocked even on a company domain", async () => {
  const res = await callback("EMPLOYER", { email: "ada@acme.co.kr" });
  assert.equal(res.location, BLOCKED);
  assert.equal(res.inserts.length, 0);
});

test("google employer whose email domain differs from hd is blocked", async () => {
  const res = await callback("EMPLOYER", { email: "ada@other.com", hd: "acme.co.kr" });
  assert.equal(res.location, BLOCKED);
  assert.equal(res.inserts.length, 0);
});

test("google personal with a gmail account still gets an exchange code", async () => {
  const res = await callback("PERSONAL", { email: "ada@gmail.com" });
  assert.match(res.location, /^https:\/\/web\.example\/auth\/callback\?code=/);
  assert.equal(res.inserts.length, 1);
});
