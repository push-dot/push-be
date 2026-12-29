import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.ts";
import { handle, resetLimits } from "../src/handler.ts";
import type { FrontEnv, Query } from "../src/handler.ts";
import { complete, STORED } from "./fakes.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const ORIGIN = "http://localhost:8765";
const REQUEST_HEADERS = "authorization,content-type,idempotency-key,last-event-id,x-client-app,a2ui-version";
const JOB = "cccccccc-cccc-cccc-cccc-cccccccccccc";

const PATHS = [
  "/health",
  "/api/v1/health",
  "/api/v1/auth/me",
  "/api/v1/code/sessions",
  `/api/v1/code/sessions/${USER}/messages/stream`,
  `/api/v1/code/sessions/${USER}/stream/active`,
  "/api/v1/code/plugins",
];

function devEnv(): FrontEnv {
  return { APP_ENV: "development", SSE_MAX_POLLS: "3" };
}

test("preflight for the web client routes is 204 and names the headers the app sends", async () => {
  for (const path of PATHS) {
    const res = await handle(new Request(`https://push-be.example${path}`, {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": REQUEST_HEADERS,
      },
    }), devEnv(), { query: async () => [] });
    assert.equal(res.status, 204, path);
    assert.equal(await res.text(), "", path);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN, path);
    assert.equal(res.headers.get("access-control-allow-credentials"), "true", path);
    const methods = res.headers.get("access-control-allow-methods") || "";
    assert.match(methods, /\bPOST\b/, path);
    assert.match(methods, /\bOPTIONS\b/, path);
    const allow = res.headers.get("access-control-allow-headers") || "";
    for (const name of ["authorization", "content-type", "idempotency-key", "last-event-id", "x-request-id", "x-client-app", "x-time-zone", "a2ui-version"]) {
      assert.match(allow, new RegExp(`\\b${name}\\b`), `${path} ${name}`);
    }
    assert.equal(res.headers.get("access-control-expose-headers"), "x-request-id", path);
    assert.equal(res.headers.get("access-control-max-age"), "7200", path);
  }
});

test("an SSE response carries the CORS headers", async () => {
  resetLimits();
  const authRow = {
    id: USER, display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
    expires_at: "2099-01-01T00:00:00Z", hits: 1,
  };
  const query: Query = async (sql) => {
    if (sql.includes("chat_events")) {return [{ id: 7, type: "token", payload: { text: "hi" }, created_at: STORED }];}
    if (sql.includes("access_tokens")) {return [{ ...authRow, conversation_id: USER, job_id: JOB }];}
    if (sql.includes("FROM conversations")) {return [{ id: USER }];}
    if (sql.includes("FROM chat_jobs")) {return [{ id: JOB }];}
    return [];
  };
  const res = await handle(new Request(`https://push-be.example/api/v1/conversations/${USER}/messages/stream/active?after=3`, {
    headers: { authorization: "Bearer secret-token", origin: ORIGIN },
  }), devEnv(), {
    query: complete(query),
    sleep: async () => {},
    now: () => new Date("2026-10-18T00:00:00Z"),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(res.headers.get("access-control-allow-credentials"), "true");
  assert.equal(res.headers.get("access-control-expose-headers"), "x-request-id");
  assert.match(await res.text(), /"type": "token"/);
});

test("OPTIONS keeps waitUntil bound when the log shipper runs", async () => {
  const ctx = {
    waitUntil(this: unknown, promise: Promise<unknown>): void {
      if (this !== ctx) {
        throw new TypeError("Illegal invocation: function called with incorrect this reference");
      }
      void promise;
    },
  };
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 202 });
  try {
    const res = await worker.fetch(new Request("https://push-be.example/api/v1/code/sessions", {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": REQUEST_HEADERS,
      },
    }), { APP_ENV: "development", DD_API_KEY: "dd-test", DD_SITE: "example.test" }, ctx);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
    assert.match(res.headers.get("access-control-allow-headers") || "", /last-event-id/);
  } finally {
    globalThis.fetch = previous;
  }
});
