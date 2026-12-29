import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.ts";
import { handle } from "../src/handler.ts";
import { observabilityConfig, sentryOptions } from "../src/observability.ts";
import type { Deps } from "../src/handler.ts";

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

/** Replaces global fetch so nothing leaves the test, and returns every call made. */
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

const PRIVATE = "made-up private note about Kim";
// First in the file: after a request without a DSN, this process sends nothing to Sentry.
test("a reported error reaches Sentry's wire without its text", async (t) => {
  const calls = stubFetch(t);
  t.mock.method(console, "error", () => {});
  const pending: Array<Promise<unknown>> = [];
  const env = {
    APP_ENV: "production",
    SENTRY_DSN: "https://key@sentry.example/1",
    get DATABASE_URL(): string { throw new TypeError(PRIVATE); },
  };
  const res = await worker.fetch(new Request("https://push-be.example/api/v1/healthz"), env, { waitUntil: (promise) => pending.push(promise) });
  await Promise.all(pending);
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /Kim/);
  const sent = calls.filter((call) => call.url.includes("sentry.example")).map((call) => String(call.init.body)).join("");
  assert.match(sent, /TypeError/);
  assert.equal(sent.includes(PRIVATE), false);
});

test("no observability secrets answers normally and sends nothing", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const res = await worker.fetch(
    new Request("https://push-be.example/healthz"),
    { APP_ENV: "production" },
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 0);
});

test("DD_API_KEY ships an http_request log with request_id and masked headers", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  const res = await worker.fetch(
    new Request("https://push-be.example/healthz?token=leak", {
      headers: { "x-request-id": "req_abc", authorization: "Bearer top-secret" },
    }),
    { APP_ENV: "production", DD_API_KEY: "dd-key", DD_SITE: "ap1.datadoghq.com" },
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);

  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://http-intake.logs.ap1.datadoghq.com/api/v2/logs");
  assert.equal(new Headers(calls[0].init.headers).get("dd-api-key"), "dd-key");
  const [log] = jsonBody(calls[0]);
  assert.equal(log.event, "http_request");
  assert.equal(log.service, "gateway");
  assert.equal(log.request_id, "req_abc");
  assert.equal(log.path, "/healthz");
  assert.equal(log.status, 200);
  assert.equal(typeof log.duration_ms, "number");
  assert.ok(!String(calls[0].init.body).includes("leak"), "query strings stay out");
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
    query: async () => [],
    now: () => {
      throw new Error("db down password=hunter2");
    },
    waitUntil: (promise) => pending.push(promise),
    capture: (error, tags) => captured.push({ error, tags }),
  };
  const res = await handle(new Request("https://push-be.example/api/v1/healthz", {
    headers: {
      "x-request-id": "req_err",
      authorization: "Bearer top-secret",
      "x-internal-secret": "internal-secret",
    },
  }), { APP_ENV: "production", DD_API_KEY: "dd-key", DD_SITE: "eu1.datadoghq.com" }, deps);
  await Promise.all(pending);

  assert.equal(res.status, 500);
  const body: unknown = await res.json();
  assert.deepEqual(body, {
    error: {
      code: "INTERNAL",
      message: "internal error",
      userMessage: "잠시 문제가 생겼어요. 조금 뒤에 다시 해 주세요.",
      requestId: "req_err",
      details: null,
    },
  });

  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].tags, { request_id: "req_err", service: "gateway", method: "GET", path: "/api/v1/healthz", status: "500" });

  const logged: unknown = JSON.parse(errors.at(-1) ?? "{}");
  assertBody<LogRecord>(logged);
  assert.equal(logged.event, "request_error");
  assert.equal(logged.request_id, "req_err");
  assert.equal(logged.path, "/api/v1/healthz");
  assert.equal(logged.headers, undefined);
  const error = logged.error;
  assertBody<Record<string, string>>(error);
  assert.ok(!JSON.stringify(error).includes("hunter2"));
  assert.ok(!JSON.stringify(logged).includes("top-secret"));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://http-intake.logs.eu1.datadoghq.com/api/v2/logs");
  const [log] = jsonBody(calls[0]);
  assert.equal(log.event, "request_error");
  assert.equal(log.request_id, "req_err");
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
    query: async () => [],
    now: () => {
      throw new Error("boom");
    },
    waitUntil: (promise) => pending.push(promise),
    capture: () => {},
  };
  const headers = {
    "x-push-internal-secret": "internal-secret-value",
    "x-push-internal-sig": "internal-sig-value",
    "x-hub-signature-256": "sha256=hub-signature-value",
    "cf-connecting-ip": "203.0.113.7",
    "x-forwarded-for": "198.51.100.9",
  };
  const res = await handle(new Request("https://push-be.example/api/v1/healthz", { headers }),
    { APP_ENV: "production", DD_API_KEY: "dd-key" }, deps);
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

test("a 5xx answer is reported to the dispatcher, a normal one is not", async (t) => {
  const calls = stubFetch(t);
  const env = { APP_ENV: "production", DISPATCH_ORIGIN: "https://dispatch.example/", DISPATCH_SECRET: "s" };
  const answer = async (path: string): Promise<number> => {
    const pending: Array<Promise<unknown>> = [];
    const res = await worker.fetch(new Request(`https://push-be.example${path}`), env, { waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
    return res.status;
  };

  assert.equal(await answer("/healthz"), 200);
  assert.equal(calls.length, 0);
  assert.ok(await answer("/api/v1/postings") >= 500);
  assert.deepEqual(calls.map((call) => call.url).filter((url) => !url.startsWith("https://sentry.example/")), ["https://dispatch.example/internal/server-error"]);
});

test("an error event goes to Sentry without its message text and local variables", () => {
  const error = new TypeError(PRIVATE);
  const event = sentryOptions(observabilityConfig({}, "gateway")).beforeSend({
    type: undefined,
    message: PRIVATE,
    extra: { __serialized__: { note: PRIVATE } },
    exception: { values: [{ type: "TypeError", value: PRIVATE, stacktrace: { frames: [{ function: "read", vars: { note: PRIVATE } }] } }] },
  }, { originalException: error });
  assert.equal(JSON.stringify(event).includes(PRIVATE), false);
  assert.equal(event.exception?.values?.[0]?.stacktrace?.frames?.[0]?.function, "read", "the frames stay");
});

test("a request without an id has one id in the log, at core and in the answer", async (t) => {
  const calls = stubFetch(t);
  const pending: Array<Promise<unknown>> = [];
  let coreRid = "";
  const res = await worker.fetch(
    new Request("https://push-be.example/api/v1/skills"),
    {
      APP_ENV: "production",
      DD_API_KEY: "dd-key",
      CORE: {
        fetch: async (request: Request) => {
          coreRid = request.headers.get("x-request-id") ?? "";
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "internal error" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        },
      },
    },
    { waitUntil: (promise) => pending.push(promise) },
  );
  await Promise.all(pending);
  const [log] = jsonBody(calls[0]);
  assert.equal(coreRid, log.request_id);
  assert.equal(res.headers.get("x-request-id"), coreRid);
  assert.match(coreRid, /^req_/);
});
