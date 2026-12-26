import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";
import { openSharedStream } from "../src/middleware/ratelimit-leases.ts";
import { AUTH_RATE_SQL, AUTH_SQL, LIST_SQL } from "../src/middleware/ratelimit-sql.ts";
import { complete } from "./fakes.ts";

const ID = "21212121-2121-4121-8121-212121212121";
const NOW = "2026-10-21T00:00:00.000Z";
const PERSON = "Hong-typed-this";
const env: FrontEnv = { APP_ENV: "production" };

type Row = Awaited<ReturnType<Deps["query"]>>[number];

const USER: Row = { id: ID, display_name: "Ada", locale: "ko", created_at: NOW, expires_at: "2027-01-01T00:00:00.000Z", plan: "PRO", company_id: ID, company_role: "owner" };

type Fake = (sql: string) => Array<Row> | null;

// Signing in answers. The first statement of the route itself fails with the person's text in the message.
const signedIn: Fake = (sql) => (sql === AUTH_SQL || sql === AUTH_RATE_SQL ? [USER] : null);

const run = async (t: TestContext, method: string, path: string, fake: Fake, more: { env?: FrontEnv; headers?: Record<string, string>; query?: string } = {}) => {
  const lines: Array<string> = [];
  t.mock.method(console, "error", (line: string) => { lines.push(line); });
  t.mock.method(console, "warn", () => undefined);
  const captured: Array<Record<string, string>> = [];
  const query = complete(async (sql) => {
    const rows = fake(sql);
    if (rows) {return rows;}
    throw new Error(`failed on ${PERSON}`);
  });
  resetLimits();
  const res = await handle(new Request(`https://gw.example${path}?${more.query ?? ""}q=${PERSON}`, {
    method,
    headers: { authorization: `Bearer ${crypto.randomUUID()}`, "x-request-id": "req_route", ...more.headers },
    ...(method === "GET" ? undefined : { body: JSON.stringify({ text: PERSON }) }),
  }), more.env ?? env, { query, now: () => new Date(NOW), capture: (_error, tags) => { captured.push(tags); } });
  const body = await res.text();
  assert.ok(!lines.join("\n").includes(PERSON), "no text of the person");
  return { res, body, captured, lines };
};

const CASES: Array<{ name: string; method: string; path: string; headers?: Record<string, string>; query?: string }> = [
  { name: "the list", method: "GET", path: "/api/v1/conversations" },
  { name: "the company list", method: "GET", path: "/api/v1/conversations", query: "audience=EMPLOYER&" },
  { name: "one conversation", method: "GET", path: `/api/v1/conversations/${ID}` },
  { name: "the messages", method: "GET", path: `/api/v1/conversations/${ID}/messages` },
  { name: "the running stream", method: "GET", path: `/api/v1/conversations/${ID}/messages/stream/active` },
  { name: "the running bot stream", method: "GET", path: `/api/v1/bots/${ID}/stream` },
  { name: "a cancel", method: "POST", path: `/api/v1/conversations/${ID}/stream/cancel` },
  { name: "a bot cancel", method: "POST", path: `/api/v1/bots/${ID}/stream/cancel` },
  { name: "the bot gate", method: "GET", path: "/api/v1/bots", headers: { "x-client-app": "push-bot" } },
];

const tagsOf = (method: string, path: string, status = "500") => ({ request_id: "req_route", service: "gateway", method, path, status });

for (const route of CASES) {
  test(`an unexpected error of ${route.name} sends one report`, async (t) => {
    const { res, body, captured, lines } = await run(t, route.method, route.path, signedIn, { headers: route.headers, query: route.query });
    assert.equal(res.status, 500);
    assert.match(body, /"code": ?"INTERNAL"/);
    assert.deepEqual(captured, [tagsOf(route.method, route.path)]);
    assert.equal(lines.length, 1);
  });
}

test("an unexpected error of the account, with the database away, sends one report", async (t) => {
  const { res, captured } = await run(t, "GET", "/api/v1/auth/me", () => null);
  assert.equal(res.status, 500);
  assert.deepEqual(captured, [tagsOf("GET", "/api/v1/auth/me")]);
});

test("a list the second way of reading made good is answered and reported once", async (t) => {
  const { res, captured } = await run(t, "GET", "/api/v1/conversations", (sql) => {
    if (sql === LIST_SQL) {return null;}
    return signedIn(sql) ?? [];
  });
  assert.equal(res.status, 200);
  assert.deepEqual(captured, [tagsOf("GET", "/api/v1/conversations", "200")]);
});

test("a sign-in the second way of reading made good is reported once", async (t) => {
  const { res, captured } = await run(t, "GET", "/api/v1/auth/me", (sql) => (sql === AUTH_SQL ? [USER] : null));
  assert.equal(res.status, 200);
  assert.deepEqual(captured, [tagsOf("GET", "/api/v1/auth/me", "200")]);
});

test("a stream whose events cannot be read sends one report", async (t) => {
  const { res, body, captured } = await run(t, "GET", `/api/v1/conversations/${ID}/messages/stream/active`, (sql) => {
    if (sql.includes("FROM chat_events") || sql.includes("chat_events_wait")) {return null;}
    if (sql.includes("concurrency_slot")) {return [{ ok: true }];}
    return signedIn(sql) ?? [{ ...USER, conversation_id: ID, job_id: ID, found: true }];
  });
  assert.equal(res.status, 200);
  assert.match(body, /"INTERNAL"/);
  assert.equal(captured.length, 1);
});

test("a send core queued without naming its job sends one report", async (t) => {
  const core = { fetch: async () => Response.json({ data: {} }, { status: 202 }) };
  const path = `/api/v1/conversations/${ID}/messages/stream`;
  const { res, captured } = await run(t, "POST", path, signedIn, { env: { ...env, CORE: core } });
  assert.equal(res.status, 500);
  assert.deepEqual(captured, [tagsOf("POST", path)]);
});

test("a proxied call the worker cannot make sends one report", async (t) => {
  const { res, captured } = await run(t, "POST", "/api/v1/postings", signedIn);
  assert.equal(res.status, 500);
  assert.deepEqual(captured, [tagsOf("POST", "/api/v1/postings")]);
});

test("a proxied call that does not arrive gets one log line and no report", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  const captured: Array<unknown> = [];
  const core = { fetch: async (): Promise<Response> => { throw new Error(PERSON); } };
  const res = await handle(new Request("https://gw.example/api/v1/postings", { method: "POST", body: "{}", headers: { "x-request-id": "req_route" } }),
    { ...env, CORE: core }, { query: async () => [], capture: (error) => { captured.push(error); } });
  assert.equal(res.status, 503);
  assert.equal(captured.length, 0);
  assert.equal(warned.mock.calls.length, 1);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /^upstream not reached rid=req_route: /);
  assert.ok(!String(warned.mock.calls[0]?.arguments[0]).includes(PERSON));
});

test("a code call that does not arrive gets one log line and no report", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  const captured: Array<unknown> = [];
  const code = { fetch: async (): Promise<Response> => { throw new Error(PERSON); } };
  resetLimits();
  const res = await handle(new Request("https://gw.example/api/v1/code/sessions", {
    headers: { authorization: "Bearer code-token", "x-request-id": "req_route" },
  }), { ...env, CODE: code, CODE_HMAC_SECRET: "a-secret-of-this-test" },
  { query: complete(async (sql) => signedIn(sql) ?? []), now: () => new Date(NOW), capture: (error) => { captured.push(error); } });
  assert.equal(res.status, 503);
  assert.equal(captured.length, 0);
  assert.equal(warned.mock.calls.length, 1);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /^code api not reached rid=req_route: /);
});

test("a stream slot that cannot be taken gets one log line", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  const down = async (): Promise<never> => { throw new Error(PERSON); };
  assert.equal(await openSharedStream({ query: down, slots: { acquire: down, renew: down, release: down } }, "hash"), "unavailable");
  assert.equal(warned.mock.calls.length, 1);
  assert.match(String(warned.mock.calls[0]?.arguments[0]), /^stream slot not taken: /);
});
