import assert from "node:assert/strict";
import { test } from "node:test";

import { signedRequest } from "../../code-api/test/sign.ts";
import { withCors } from "../src/http.ts";
import { handle } from "../src/handler.ts";
import type { FrontEnv } from "../src/handler.ts";
import { isolate } from "../src/middleware/ratelimit.ts";
import { logRequest, observabilityConfig } from "../src/observability.ts";
import { invalidateAfterWrite } from "../src/routes/proxy.ts";

// The time the shared signing helper signs with.
const NOW = new Date("2026-12-12T00:00:00Z");
const USER = "12345678-1234-5678-1234-567812345678";
const SECRET = "code-test-secret";

test("without the Code binding an internal session request goes to the Code origin, signed", async (t) => {
  const sent: Array<{ url: string; signature: string | null }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    sent.push({ url: input, signature: new Headers(init.headers).get("x-push-code-sig") });
    return new Response("{}", { status: 201 });
  });
  const body = JSON.stringify({ userId: USER, botId: USER, title: "Code", conversationId: USER });
  const { headers } = await signedRequest("POST", "/api/v1/internal/code/sessions", body, { audience: "internal", key: "bot-turn:1" });
  const env: FrontEnv = { CODE_HMAC_SECRET: SECRET, CODE_ORIGIN: "https://code.example" };
  const res = await handle(new Request("https://push-be.example/api/v1/internal/code/sessions", { method: "POST", headers, body }),
    env, { query: async () => [], now: () => NOW, sleep: async () => {} });
  assert.equal(res.status, 201);
  assert.equal(sent[0]?.url, "https://code.example/api/v1/internal/code/sessions");
  assert.ok(sent[0]?.signature);
});

test("a logout is not failed by a cache that cannot be cleared", async (t) => {
  t.mock.method(isolate, "dropAuth", () => { throw new Error("cache broke"); });
  const request = new Request("https://push-be.example/api/v1/auth/logout", { method: "POST", headers: { authorization: "Bearer t" } });
  await invalidateAfterWrite(request, "/api/v1/auth/logout", { query: async () => [], now: () => NOW, sleep: async () => {} });
});

test("a request whose address cannot be read is still logged, without a path", (t) => {
  const lines: Array<string> = [];
  t.mock.method(console, "info", (line: string) => { lines.push(line); });
  const request = new Request("https://push-be.example/api/v1/health");
  Object.defineProperty(request, "url", { value: "not a url" });
  logRequest(observabilityConfig({}, "gateway"), request, new Response(null, { status: 200 }), "rid", 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /"path":""/);
});

test("a response whose body is already read is handed back rather than throwing", async () => {
  const response = new Response("x");
  await response.text();
  assert.equal(withCors(new Request("https://push-be.example/"), {}, response), response);
});
