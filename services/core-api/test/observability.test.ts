import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.ts";
import { handle } from "../src/handler.ts";
import type { Deps } from "../src/types.ts";

interface SentryCall {
  error: unknown;
  tags: Record<string, string>;
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

type LogValue = string | number | { [key: string]: string };
type LogRecord = { [key: string]: LogValue };

function assertBody<T>(_value: unknown): asserts _value is T { /* the test's own assertions check the shape it reads */ }

function stubFetch(t: { after(fn: () => void): void }): Array<FetchCall> {
  const calls: Array<FetchCall> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response("{}", { status: 202 });
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function jsonBody(call: FetchCall): Array<LogRecord> {
  const parsed: unknown = JSON.parse(String(call.init.body));
  assertBody<Array<LogRecord>>(parsed);
  return parsed;
}

test("no observability secrets answers normally and sends nothing", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const res = await worker.fetch(
    new Request("https://core.example/api/v1/me"),
    { APP_ENV: "production" },
    { waitUntil: (promise) => pending.push(promise) },
  );
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
});

test("DD_API_KEY ships an http_request log with request_id", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const res = await worker.fetch(
    new Request("https://core.example/api/v1/me", { headers: { "x-request-id": "req_core" } }),
    { APP_ENV: "production", DD_API_KEY: "dd-key" },
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);

  assert.equal(res.status, 401);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://http-intake.logs.datadoghq.com/api/v2/logs");
  assert.equal(new Headers(calls[0].init.headers).get("dd-api-key"), "dd-key");
  const [log] = jsonBody(calls[0]);
  assert.equal(log.event, "http_request");
  assert.equal(log.service, "core-api");
  assert.equal(log.request_id, "req_core");
  assert.equal(log.status, 401);
});

test("an unhandled exception keeps the 500, logs it redacted, and reaches Sentry and Datadog", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const captured: Array<SentryCall> = [];
  const errors: Array<string> = [];
  t.mock.method(console, "error", (...args: Array<unknown>) => {
    errors.push(args.map(String).join(" "));
  });
  const deps: Deps = {
    query: async () => {
      throw new Error("db down password=hunter2");
    },
    waitUntil: (promise) => pending.push(promise),
    capture: (error, tags) => captured.push({ error, tags }),
  };
  const res = await handle(new Request("https://core.example/api/v1/auth/exchange", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-request-id": "req_core_err",
      authorization: "Bearer top-secret",
    },
    body: JSON.stringify({ code: "abc", codeVerifier: "verifier" }),
  }), { APP_ENV: "production", DD_API_KEY: "dd-key" }, deps);
  await Promise.all(pending);

  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), {
    error: { code: "INTERNAL", message: "internal error", requestId: "req_core_err", details: null },
  });
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].tags, { request_id: "req_core_err", service: "core-api", method: "POST", path: "/api/v1/auth/exchange", status: "500" });

  const logged: unknown = JSON.parse(errors.at(-1) ?? "{}");
  assertBody<LogRecord>(logged);
  assert.equal(logged.event, "request_error");
  assert.equal(logged.request_id, "req_core_err");
  assert.equal(logged.headers, undefined);
  const error = logged.error;
  assertBody<Record<string, string>>(error);
  assert.ok(!JSON.stringify(error).includes("hunter2"));
  assert.ok(!JSON.stringify(logged).includes("top-secret"));

  const [log] = jsonBody(calls[0]);
  assert.equal(log.event, "request_error");
  assert.equal(log.request_id, "req_core_err");
  assert.ok(!String(calls[0].init.body).includes("top-secret"));
});

test("a 500 log drops internal, signature and client-IP headers", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const errors: Array<string> = [];
  t.mock.method(console, "error", (...args: Array<unknown>) => {
    errors.push(args.map(String).join(" "));
  });
  const deps: Deps = {
    query: async () => {
      throw new Error("boom");
    },
    waitUntil: (promise) => pending.push(promise),
    capture: () => {},
  };
  const headers = {
    "content-type": "application/json",
    "x-push-internal-secret": "internal-secret-value",
    "x-push-internal-sig": "internal-sig-value",
    "x-hub-signature-256": "sha256=hub-signature-value",
    "cf-connecting-ip": "203.0.113.7",
    "x-forwarded-for": "198.51.100.9",
  };
  const res = await handle(new Request("https://core.example/api/v1/auth/exchange", {
    method: "POST",
    headers,
    body: JSON.stringify({ code: "abc", codeVerifier: "verifier" }),
  }), { APP_ENV: "production", DD_API_KEY: "dd-key", INTERNAL_API_SECRET: "internal-secret-value" }, deps);
  await Promise.all(pending);

  assert.equal(res.status, 500);
  const consoleOutput = errors.join("\n");
  const datadogOutput = String(calls[0].init.body);
  for (const value of Object.values(headers)) {
    assert.ok(!consoleOutput.includes(value), value);
    assert.ok(!datadogOutput.includes(value), value);
  }
  const logged: unknown = JSON.parse(errors.at(-1) ?? "{}");
  assertBody<LogRecord>(logged);
  assert.equal(logged.headers, undefined);
});
