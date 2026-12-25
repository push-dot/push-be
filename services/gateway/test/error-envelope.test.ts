import assert from "node:assert/strict";
import { test } from "node:test";

import errorCodes from "../../../packages/contracts/error-codes.json" with { type: "json" };
import { errorResponse, localizeError, rateLimited } from "../src/http.ts";
import { proxy, proxyPython } from "../src/routes/proxy.ts";
import type { Deps, FrontEnv } from "../src/types.ts";

const CODES: Record<string, { ko: string }> = errorCodes;

function assertBody<T>(_value: unknown): asserts _value is T { /* the test's own assertions check the shape it reads */ }
const readJson = async <T>(res: Response): Promise<T> => {
  const body: unknown = await res.json();
  assertBody<T>(body);
  return body;
};

test("errorResponse adds the Korean userMessage and falls back to INTERNAL", async () => {
  const known = await readJson<{ error: { userMessage: string } }>(errorResponse(404, "NOT_FOUND", "x", "rid"));
  assert.equal(known.error.userMessage, CODES.NOT_FOUND.ko);
  const unknown = await readJson<{ error: { userMessage: string } }>(errorResponse(404, "ZZZ", "x", "rid"));
  assert.equal(unknown.error.userMessage, CODES.INTERNAL.ko);
});

test("rateLimited counts down to the next minute", async () => {
  const res = rateLimited("rid", Date.UTC(2026, 0, 1, 0, 0, 53));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  const body = await readJson<{ error: { details: { retryAfterSec: number } } }>(res);
  assert.equal(body.error.details.retryAfterSec, 7);
});

test("relay keeps the upstream error, adds userMessage and retry-after, and keeps cookies", async () => {
  const binding = {
    fetch: async () => new Response(JSON.stringify({
      error: { code: "RATE_LIMITED", message: "m", requestId: "r1", details: { retryAfterSec: 7 } },
    }), { status: 429, headers: [["content-type", "application/json"], ["set-cookie", "a=1"], ["set-cookie", "b=2"]] }),
  };
  const res = await proxy(new Request("https://gw.example/api/v1/x"), binding, "rid");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2"]);
  const body = await readJson<{ error: { userMessage: string; requestId: string } }>(res);
  assert.equal(body.error.userMessage, CODES.RATE_LIMITED.ko);
  assert.equal(body.error.requestId, "r1");
});

test("a binding throw becomes a retryable 503", async () => {
  const binding = { fetch: async (): Promise<Response> => { throw new Error("down"); } };
  const res = await proxy(new Request("https://gw.example/api/v1/x"), binding, "rid");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  const body = await readJson<{ error: { code: string } }>(res);
  assert.equal(body.error.code, "TEMPORARILY_UNAVAILABLE");
});

test("a non-JSON 502 from the AI origin becomes a retryable 503", async () => {
  const env = { AI_ORIGIN: "https://ai.example", AI_SHARED_SECRET: "secret" } as FrontEnv;
  const deps = {
    query: async () => [],
    fetch: async () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }),
  } as Deps;
  const res = await proxyPython(new Request("https://gw.example/api/v1/ai/generate", { method: "POST", body: "{}" }), env, deps, "rid");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "5");
  const body = await readJson<{ error: { code: string } }>(res);
  assert.equal(body.error.code, "TEMPORARILY_UNAVAILABLE");
});

test("a successful JSON response passes through byte-equal", async () => {
  const text = JSON.stringify({ data: { ok: true, nested: [1, 2, 3] } });
  const binding = {
    fetch: async () => new Response(text, { status: 200, headers: { "content-type": "application/json" } }),
  };
  const res = await proxy(new Request("https://gw.example/api/v1/x"), binding, "rid");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), text);
});

test("an upstream JSON error without an error object passes through", async () => {
  const binding = {
    fetch: async () => new Response('{"x":1}', { status: 404, headers: { "content-type": "application/json" } }),
  };
  const res = await proxy(new Request("https://gw.example/api/v1/x"), binding, "rid");
  assert.equal(res.status, 404);
  assert.equal(await res.text(), '{"x":1}');
});
test("a deadline refusal carries exactly the Korean and the English sentence", async () => {
  const answer = errorResponse(409, "POSTING_DEADLINE_PASSED", "x", "rid");
  for (const [lang, sentence] of [["ko", "지원 기간이 끝났어요."], ["en", "The application period has ended."]] as const) {
    const body = await readJson<{ error: { userMessage: string } }>(await localizeError(answer.clone(), lang));
    assert.equal(body.error.userMessage, sentence);
  }
});
