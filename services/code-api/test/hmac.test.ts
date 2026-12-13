import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { macEquals, resetCodeReplayCache, verifyCodeRequest } from "../src/hmac.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

beforeEach(() => { resetCodeReplayCache(); });

const nowMs = NOW.getTime();

test("a signed request verifies and a tampered signature does not", async () => {
  const ok = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{}"), SECRET, nowMs);
  assert.ok(!(ok instanceof Response));
  if (ok instanceof Response) {return;}
  assert.equal(ok.userId, USER);
  assert.equal(ok.plan, "PRO");
  assert.equal(ok.audience, "user");
  assert.equal(ok.rawBody, "{}");

  const bad = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{}", { tamper: true }), SECRET, nowMs);
  assert.ok(bad instanceof Response);
  if (!(bad instanceof Response)) {return;}
  assert.equal(bad.status, 401);
  const body: { error: { code: string } } = await bad.json();
  assert.equal(body.error.code, "UNAUTHENTICATED");
});

test("the wrong secret, a stale timestamp, a missing signature, and a FREE plan are rejected", async () => {
  const wrong = await verifyCodeRequest(await signedRequest("GET", "/api/v1/code/sessions", "", { secret: "other" }), SECRET, nowMs);
  assert.ok(wrong instanceof Response && wrong.status === 401);

  const stale = await verifyCodeRequest(await signedRequest("GET", "/api/v1/code/sessions", ""), SECRET, nowMs + 120_000);
  assert.ok(stale instanceof Response && stale.status === 401);

  const naked = await verifyCodeRequest(new Request("https://code-api.internal/api/v1/code/sessions"), SECRET, nowMs);
  assert.ok(naked instanceof Response && naked.status === 401);

  const free = await verifyCodeRequest(await signedRequest("GET", "/api/v1/code/sessions", "", { plan: "FREE" }), SECRET, nowMs);
  assert.ok(free instanceof Response && free.status === 403);
  if (!(free instanceof Response)) {return;}
  const body: { error: { code: string; details: { requiredPlan: string } } } = await free.json();
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "PRO");
});

test("mac comparison accepts an equal digest and rejects a one-character difference", () => {
  assert.equal(macEquals("ab", "ab"), true);
  assert.equal(macEquals("ab", "ac"), false);
  assert.equal(macEquals("ab", "abc"), false);
});

test("a repeated mutating request without an idempotency key is rejected", async () => {
  const first = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{\"title\":\"replay\"}"), SECRET, nowMs);
  assert.ok(!(first instanceof Response));
  const second = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{\"title\":\"replay\"}"), SECRET, nowMs);
  assert.ok(second instanceof Response && second.status === 401);
  const again = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{\"title\":\"replay\"}", { key: "create-replay" }), SECRET, nowMs);
  assert.ok(!(again instanceof Response));
  const retry = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/sessions", "{\"title\":\"replay\"}", { key: "create-replay" }), SECRET, nowMs);
  assert.ok(!(retry instanceof Response));
});

test("an empty secret is not treated as open", async () => {
  const res = await verifyCodeRequest(await signedRequest("GET", "/api/v1/code/sessions", ""), "", nowMs);
  assert.ok(res instanceof Response && res.status === 500);
});
