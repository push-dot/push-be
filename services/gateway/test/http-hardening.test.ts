import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv, Query } from '../src/handler.ts';
import { requestIdOf } from "../src/http.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const env = { APP_ENV: "production" } as FrontEnv;

const rid = (value: string) => requestIdOf(new Request("https://x.test/", { headers: { "x-request-id": value } }));

test("a client request id outside [A-Za-z0-9._:-] is replaced, not echoed or forwarded", () => {
  assert.equal(rid("req_abc-1.2:3"), "req_abc-1.2:3");
  for (const bad of ["a b", "<script>", "a\tb", "x".repeat(129), "ä"]) {
    assert.match(rid(bad), /^req_[0-9a-f-]{36}$/, bad);
  }
});

test("responses vary on Origin whether or not the origin is allowed", async () => {
  for (const origin of ["http://localhost:5173", "https://evil.example"]) {
    const res = await handle(new Request("https://push-be.example/healthz", { headers: { origin } }), env, { query: async () => [] });
    assert.match(res.headers.get("vary") || "", /Origin/, origin);
  }
  const preflight = await handle(new Request("https://push-be.example/api/v1/auth/me", {
    method: "OPTIONS", headers: { origin: "http://localhost:5173" },
  }), env, { query: async () => [] });
  assert.equal(preflight.headers.get("vary"), "Origin");
});

test("fo-web origins get allow-origin and credentials; an unknown https origin does not", async () => {
  const deps = { query: async () => [] } as Deps;
  for (const origin of [
    "https://push-fo-web.youngjoon568.workers.dev",
    "https://push.devcyjoon.tech",
  ]) {
    const res = await handle(new Request("https://push-be.example/api/v1/auth/me", {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "GET" },
    }), env, deps);
    assert.equal(res.headers.get("access-control-allow-origin"), origin, origin);
    assert.equal(res.headers.get("access-control-allow-credentials"), "true", origin);
  }
  const denied = await handle(new Request("https://push-be.example/api/v1/auth/me", {
    method: "OPTIONS",
    headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
  }), env, deps);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
  assert.equal(denied.headers.get("access-control-allow-credentials"), null);
});

test("the two web hosts get allow-origin on the preflight and the answer; a look-alike gets nothing", async () => {
  resetLimits();
  const deps = { query: async () => [] } as Deps;
  const ask = (origin: string, method: string): Promise<Response> => {
    const headers = new Headers({ origin });
    if (method === "OPTIONS") {headers.set("access-control-request-method", "GET");}
    return handle(new Request("https://push-be.example/api/v1/auth/me", { method, headers }), env, deps);
  };
  for (const method of ["OPTIONS", "GET"]) {
    for (const origin of ["https://personal.push.devcyjoon.tech", "https://company.push.devcyjoon.tech"]) {
      const res = await ask(origin, method);
      assert.equal(res.headers.get("access-control-allow-origin"), origin, `${method} ${origin}`);
      assert.equal(res.headers.get("access-control-allow-credentials"), "true", `${method} ${origin}`);
    }
    for (const origin of ["https://personal.push.devcyjoon.tech.example.com", "http://personal.push.devcyjoon.tech", "https://other.push.devcyjoon.tech"]) {
      const res = await ask(origin, method);
      assert.equal(res.headers.get("access-control-allow-origin"), null, `${method} ${origin}`);
      assert.equal(res.headers.get("access-control-allow-credentials"), null, `${method} ${origin}`);
    }
  }
});

test("a cursor timestamp is sent to Postgres in canonical ISO form", async () => {
  resetLimits();
  const seen: Array<Array<unknown>> = [];
  const query: Query = async (sql, params) => {
    if (sql.includes("access_tokens")) {
      seen.push(params);
      return [{ id: USER, created_at: "2026-01-02T03:04:05Z", expires_at: "2099-01-01T00:00:00Z", hits: 1, rows: [] }];
    }
    return [];
  };
  const cursor = encodeURIComponent(btoa(`Sun, 01 Mar 2026 00:00:00 GMT|${USER}`));
  const res = await handle(new Request(`https://push-be.example/api/v1/conversations?cursor=${cursor}`, {
    headers: { authorization: "Bearer tok" },
  }), env, { query, now: () => new Date("2026-10-18T00:00:00Z") });
  assert.equal(res.status, 200);
  assert.equal(seen[0][8], "2026-03-01T00:00:00Z");
});

test("localhost origins get CORS credentials only when APP_ENV is development", async () => {
  const deps = { query: async () => [] } as Deps;
  const ask = (e: FrontEnv, origin: string) => handle(new Request("https://push-be.example/api/v1/auth/me", {
    method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" },
  }), e, deps);
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:3000"]) {
    const prod = await ask(env, origin);
    assert.equal(prod.headers.get("access-control-allow-origin"), null, origin);
    assert.equal(prod.headers.get("access-control-allow-credentials"), null, origin);
    const dev = await ask({ APP_ENV: "development" }, origin);
    assert.equal(dev.headers.get("access-control-allow-origin"), origin, origin);
  }
});
