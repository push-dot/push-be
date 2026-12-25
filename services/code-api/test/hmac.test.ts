import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_BODY_BYTES, macEquals, verifyCodeRequest } from "../src/hmac.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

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
  assert.equal(body.error.code, "CODE_PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "PRO");
});

test("mac comparison accepts an equal digest and rejects a one-character difference", () => {
  assert.equal(macEquals("ab", "ab"), true);
  assert.equal(macEquals("ab", "ac"), false);
  assert.equal(macEquals("ab", "abc"), false);
});

test("the signature covers x-code-nonce", async () => {
  const nonce = crypto.randomUUID();
  const ok = await verifyCodeRequest(await signedRequest("POST", "/api/v1/code/plugins/pstack/install", "{}", { nonce }), SECRET, nowMs);
  assert.ok(!(ok instanceof Response));
  if (ok instanceof Response) {return;}
  assert.equal(ok.nonce, nonce);
  const stripped = await signedRequest("POST", "/api/v1/code/plugins/pstack/install", "{}", { nonce });
  stripped.headers.delete("x-code-nonce");
  const bad = await verifyCodeRequest(stripped, SECRET, nowMs);
  assert.ok(bad instanceof Response && bad.status === 401);
});

test("an empty secret is not treated as open", async () => {
  const res = await verifyCodeRequest(await signedRequest("GET", "/api/v1/code/sessions", ""), "", nowMs);
  assert.ok(res instanceof Response && res.status === 500);
});

test("a signature header that is not 64 hex characters is a 401, and the body is not read", async () => {
  for (const header of ["x-push-code-sig", "x-push-body-sha256"]) {
    const request = await signedRequest("POST", "/api/v1/code/sessions", "x".repeat(MAX_BODY_BYTES + 1));
    request.headers.set(header, "not-hex");
    const res = await verifyCodeRequest(request, SECRET, nowMs);
    assert.ok(res instanceof Response && res.status === 401, header);
    assert.equal(request.bodyUsed, false, header);
  }
});

test("a signed body over the limit is a 413, also without a content-length header", async () => {
  const request = await signedRequest("POST", "/api/v1/code/sessions", "x".repeat(MAX_BODY_BYTES + 1));
  assert.equal(request.headers.get("content-length"), null);
  const res = await verifyCodeRequest(request, SECRET, nowMs);
  assert.ok(res instanceof Response && res.status === 413);
  if (!(res instanceof Response)) {return;}
  const body: { error: { code: string } } = await res.json();
  assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
});
