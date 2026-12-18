import assert from "node:assert/strict";
import { test } from "node:test";

import { scheduleChatJob } from "../src/conversations/schedule-chat-job.ts";
import { handle } from "../src/handler.ts";
import { traceIdOf, withTrace } from "../src/http.ts";
import { logRequest, observabilityConfig, reportError } from "../src/observability.ts";
import { deliverPush } from "../src/push/notifier.ts";
import { ctxFor } from "../test-support/recorder.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const USER: UserRow = {
  id: "33333333-3333-4333-8333-333333333333", displayName: "Ada", locale: "ko", email: "ada@example.test",
  provider: "email", plan: "PRO", subscriptionStatus: "active", stripeCustomerId: null, periodEndsAt: null,
  createdAt: "2026-01-02T03:04:05Z", accountType: "PERSONAL", companyId: null, companyRole: null,
};

const deps = { query: async () => ({ rows: [], rowCount: 0 }) };

test("an incoming x-trace-id is preserved on the response", async () => {
  const res = await handle(new Request("https://core.example/api/v1/me", {
    headers: { "x-request-id": "req-1", "x-trace-id": "trace-1" },
  }), { APP_ENV: "production" }, deps);
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-trace-id"), "trace-1");
});

test("without x-trace-id the response carries the request id", async () => {
  const res = await handle(new Request("https://core.example/api/v1/me", {
    headers: { "x-request-id": "req-2" },
  }), { APP_ENV: "production" }, deps);
  assert.equal(res.headers.get("x-trace-id"), "req-2");
});

test("traceIdOf ignores an over-long header", () => {
  const request = new Request("https://core.example/", { headers: { "x-trace-id": "x".repeat(129) } });
  assert.equal(traceIdOf(request), "");
});

test("withTrace adds the id and keeps headers already on a Request", async () => {
  let seen = new Headers();
  const traced = withTrace("trace-3", async (_input, init) => {
    seen = new Headers(init?.headers);
    return new Response("{}");
  });
  await traced(new Request("https://example.test/", { headers: { authorization: "Bearer t" } }));
  assert.equal(seen.get("x-trace-id"), "trace-3");
  assert.equal(seen.get("authorization"), "Bearer t");
});

test("request logs carry the trace id", () => {
  const lines: Array<string> = [];
  const original = console.info;
  console.info = (line?: unknown) => { lines.push(String(line)); };
  try {
    logRequest(
      observabilityConfig({ APP_ENV: "production" }, "core-api"),
      new Request("https://core.example/api/v1/me"),
      new Response(null, { status: 204 }),
      "rid",
      Date.now(),
      undefined,
      "trace-4",
    );
  } finally {
    console.info = original;
  }
  assert.equal(JSON.parse(lines[0]).trace_id, "trace-4");
});

test("error logs carry the trace id", () => {
  const lines: Array<string> = [];
  const original = console.error;
  console.error = (line?: unknown) => { lines.push(String(line)); };
  try {
    reportError(
      new Error("boom"),
      observabilityConfig({ APP_ENV: "production" }, "core-api"),
      new Request("https://core.example/api/v1/me"),
      "rid",
      { capture: () => {} },
      "trace-5",
    );
  } finally {
    console.error = original;
  }
  assert.equal(JSON.parse(lines[0]).trace_id, "trace-5");
});

const traceCtx = (fetchImpl: typeof fetch): Ctx => ({
  request: new Request("https://core.example/"),
  env: { AI_ORIGIN: "https://bot.example.test" },
  deps: { query: async () => ({ rows: [], rowCount: 0 }), fetch: fetchImpl },
  rid: "rid",
  traceId: "trace-6",
  url: new URL("https://core.example/"),
  user: USER,
  now: new Date("2026-11-26T00:00:00Z"),
});

test("the AI wake carries the trace id", async () => {
  let headers = new Headers();
  const ctx = traceCtx(async (_input, init) => {
    headers = new Headers(init?.headers);
    return new Response("ok");
  });
  await scheduleChatJob(ctx, "11111111-1111-4111-8111-111111111111");
  assert.equal(headers.get("x-trace-id"), "trace-6");
});

test("an Expo push carries the trace id", async () => {
  let headers = new Headers();
  const ctx = ctxFor({
    query: async () => ({ rows: [{ token: "device", app: "push" }], rowCount: 1 }),
    fetch: async (_input, init) => {
      headers = new Headers(init?.headers);
      return new Response("{}");
    },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-token" });
  ctx.traceId = "trace-7";
  await deliverPush(ctx, "u", "title", "body", {}, "push");
  assert.equal(headers.get("x-trace-id"), "trace-7");
});

test("the dispatcher kick carries the trace id", async () => {
  const { withDispatcher, kickDispatcher } = await import("../src/jobs/enqueue.ts");
  let headers = new Headers();
  const fetchImpl = async (_input: RequestInfo | URL, init?: RequestInit) => {
    headers = new Headers(init?.headers);
    return new Response("{}", { status: 200 });
  };
  await withDispatcher(
    { DISPATCH_ORIGIN: "https://dispatch.example.test", DISPATCH_SECRET: "s" },
    fetchImpl,
    () => kickDispatcher("q:chat"),
    "trace-8",
  );
  assert.equal(headers.get("x-trace-id"), "trace-8");
});