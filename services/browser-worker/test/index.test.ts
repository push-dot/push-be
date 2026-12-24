import assert from "node:assert/strict";
import { test } from "node:test";

import { handleWorker } from "../src/index.ts";
import { signBrowserRequest } from "../src/hmac.ts";
import type { BrowserEnv } from "../src/types.ts";

const SECRET = "browser-hmac-test-secret";
const USER = "11111111-1111-4111-8111-111111111111";
const NOW = 1_800_000_000_000;

function envWith(calls: Array<{ user: string; path: string }>): BrowserEnv {
  return {
    BROWSER_HMAC_SECRET: SECRET,
    BROWSER_SITE_ACTIONS_ENABLED: "true",
    BROWSER_SESSIONS: {
      getByName(user: string) {
        return {
          async fetch(request: Request): Promise<Response> {
            calls.push({ user, path: new URL(request.url).pathname });
            return Response.json({ status: "ok", user });
          },
        };
      },
    },
  };
}

async function signed(body: string, user = USER): Promise<Request> {
  const ts = String(Math.floor(NOW / 1000));
  const path = "/session/snapshot";
  const { signature, bodySha256 } = await signBrowserRequest(SECRET, {
    ts, method: "POST", path, query: "", userId: user, body,
  });
  return new Request(`https://browser.internal${path}`, {
    method: "POST",
    headers: {
      "x-push-browser-ts": ts,
      "x-push-browser-user": user,
      "x-push-browser-sig": signature,
      "x-push-browser-body-sha256": bodySha256,
    },
    body,
  });
}

test("health needs no signature", async () => {
  const response = await handleWorker(
    new Request("https://browser.internal/healthz"),
    {},
    () => NOW,
  );
  assert.equal(response.status, 200);
});

test("an unsigned call never reaches a session", async () => {
  const calls: Array<{ user: string; path: string }> = [];
  const response = await handleWorker(
    new Request("https://browser.internal/session/snapshot", { method: "POST", body: "{}" }),
    envWith(calls),
    () => NOW,
  );
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test("a signed call goes to the Durable Object named by the signed user", async () => {
  const calls: Array<{ user: string; path: string }> = [];
  const response = await handleWorker(await signed("{}"), envWith(calls), () => NOW);
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [{ user: USER, path: "/session/snapshot" }]);
  const body: unknown = await response.json();
  assert.ok(typeof body === "object" && body !== null && "user" in body);
  assert.equal(body.user, USER);
});

test("a missing HMAC secret fails closed", async () => {
  const response = await handleWorker(await signed("{}"), { BROWSER_SESSIONS: envWith([]).BROWSER_SESSIONS }, () => NOW);
  assert.equal(response.status, 500);
});

test("site sessions are refused while site actions are off", async () => {
  const calls: Array<{ user: string; path: string }> = [];
  const env = { ...envWith(calls), BROWSER_SITE_ACTIONS_ENABLED: undefined };
  const response = await handleWorker(await signed("{}"), env, () => NOW);
  assert.equal(response.status, 403);
  assert.deepEqual(calls, []);
});
