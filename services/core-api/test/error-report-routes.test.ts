import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const ID = "21212121-2121-4121-8121-212121212121";
const NOW = "2026-10-21T00:00:00.000Z";
const TOKEN = "local-dev-token";
const PERSON = "Hong-typed-this";
const env: CoreEnv = {
  APP_ENV: "development", DEV_AUTH_TOKEN: TOKEN, DEV_USER_ID: USER, INTERNAL_JOB_TOKEN: "job-token-of-this-test",
  AI_SHARED_SECRET: "shared-secret-of-this-test",
};
const bearer = { authorization: `Bearer ${TOKEN}` };
const job = { authorization: "Bearer job-token-of-this-test" };

type Case = { kind: string; method: string; path: string; headers: Record<string, string>; body?: Record<string, string | number | boolean> };

const CASES: Array<Case> = [
  { kind: "GET", method: "GET", path: "/api/v1/me/bookmarks", headers: bearer },
  { kind: "POST", method: "POST", path: "/api/v1/conversations", headers: bearer, body: { title: PERSON } },
  { kind: "PATCH", method: "PATCH", path: `/api/v1/conversations/${ID}`, headers: bearer, body: { title: PERSON, expectedRevision: 1 } },
  { kind: "PUT", method: "PUT", path: "/api/v1/me/consents/terms", headers: bearer, body: { marketing: false } },
  { kind: "DELETE", method: "DELETE", path: `/api/v1/conversations/${ID}`, headers: bearer },
  { kind: "stream", method: "POST", path: `/api/v1/conversations/${ID}/messages/stream`, headers: bearer, body: { text: PERSON } },
  { kind: "webhook", method: "POST", path: "/api/v1/integrations/google/calendar/webhook",
    headers: { "x-goog-channel-id": ID, "x-goog-channel-token": "token", "x-goog-resource-state": "exists", "x-goog-resource-id": "resource" } },
  { kind: "internal", method: "POST", path: "/api/v1/internal/notifications/followups-due", headers: job },
  { kind: "public sign-in", method: "POST", path: "/api/v1/auth/exchange", headers: {}, body: { code: PERSON, codeVerifier: PERSON } },
];

// Signing in and the limits answer. The first statement of the route itself fails with the person's text in the message.
const query: Deps["query"] = async (sql) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
  if (sql.startsWith("SELECT id, display_name, locale, plan")) {
    return { rows: [{ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", created_at: NOW }], rowCount: 1 };
  }
  throw new Error(`route failed on ${PERSON}`);
};

for (const route of CASES) {
  test(`an unexpected error of a ${route.kind} route sends one report`, async (t) => {
    const lines: Array<string> = [];
    t.mock.method(console, "error", (line: string) => { lines.push(line); });
    const captured: Array<Record<string, string>> = [];
    resetLimits();
    const res = await handle(new Request(`https://core.example${route.path}?q=${PERSON}`, {
      method: route.method,
      headers: { "content-type": "application/json", "idempotency-key": ID, "x-request-id": "req_route", ...route.headers },
      ...(route.body ? { body: JSON.stringify(route.body) } : undefined),
    }), env, { query, now: () => new Date(NOW), capture: (_error, tags) => { captured.push(tags); } });

    assert.equal(res.status, 500);
    assert.deepEqual(captured, [{ request_id: "req_route", service: "core-api", method: route.method, path: route.path, status: "500" }]);
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]?.includes(PERSON), "no text of the person");
    const line: unknown = JSON.parse(lines[0] ?? "");
    assert.partialDeepStrictEqual(line, { event: "request_error", request_id: "req_route", method: route.method, path: route.path, status: 500 });
  });
}
