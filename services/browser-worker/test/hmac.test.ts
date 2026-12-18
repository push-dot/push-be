import assert from "node:assert/strict";
import { test } from "node:test";

import { signBrowserRequest, verifyBrowserRequest } from "../src/hmac.ts";

const SECRET = "browser-hmac-test-secret";
const USER = "11111111-1111-4111-8111-111111111111";
const NOW = 1_800_000_000_000;

async function signed(body: string, path = "/session/open"): Promise<Request> {
  const ts = String(Math.floor(NOW / 1000));
  const input = { ts, method: "POST", path, query: "", userId: USER, body };
  const { signature, bodySha256 } = await signBrowserRequest(SECRET, input);
  return new Request(`https://browser.internal${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-push-browser-ts": ts,
      "x-push-browser-user": USER,
      "x-push-browser-sig": signature,
      "x-push-browser-body-sha256": bodySha256,
    },
    body,
  });
}

test("a signed request verifies and returns its user", async () => {
  const request = await signed(JSON.stringify({ domain: "shop.example.test" }));
  const verified = await verifyBrowserRequest(request, SECRET, NOW);
  assert.ok(!(verified instanceof Response));
  assert.equal(verified.userId, USER);
  assert.equal(verified.rawBody, JSON.stringify({ domain: "shop.example.test" }));
});

test("a wrong secret, a stale timestamp, or a changed body is rejected", async () => {
  const request = await signed("{}");
  assert.ok((await verifyBrowserRequest(request.clone(), "other", NOW)) instanceof Response);
  assert.ok((await verifyBrowserRequest(request.clone(), SECRET, NOW + 120_000)) instanceof Response);

  const tampered = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: '{"domain":"evil.example"}',
  });
  assert.ok((await verifyBrowserRequest(tampered, SECRET, NOW)) instanceof Response);
});

test("a missing secret is a configuration error, not an open door", async () => {
  const request = await signed("{}");
  const response = await verifyBrowserRequest(request, "", NOW);
  assert.ok(response instanceof Response);
  assert.equal(response.status, 500);
});