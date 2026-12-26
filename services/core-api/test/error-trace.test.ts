import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const POSTING = "21212121-2121-4121-8121-212121212121";
const APPROVAL = "51515151-5151-4151-8151-515151515151";
const KEY = "61616161-6161-4161-8161-616161616161";
const PATH = `/api/v1/postings/${POSTING}/close`;
const NOW = "2026-10-21T00:00:00.000Z";
const BODY = '{"error": {"code": "INTERNAL", "message": "internal error", "requestId": "req_trace", "details": null}}';
const TOKEN = "local-dev-token";
const SECRET = "internal-secret-of-this-test";
const env: CoreEnv = { APP_ENV: "development", DEV_AUTH_TOKEN: TOKEN, DEV_USER_ID: USER, INTERNAL_API_SECRET: SECRET };

const one = (row: Awaited<ReturnType<Deps["query"]>>["rows"][number]) => ({ rows: [row], rowCount: 1 });

type Fault = "route" | "keyInsert" | "none" | "internal" | "outside";

const setup = (t: TestContext) => {
  const lines: Array<{ event: string; path: string; request_id: string; code?: string }> = [];
  for (const method of ["error", "warn"] as const) {
    t.mock.method(console, method, (line: string) => { lines.push(JSON.parse(line)); });
  }
  const state = { fault: "none" as Fault, held: false, routeRuns: 0, released: 0 };
  const captured: Array<unknown> = [];
  const query: Deps["query"] = async (sql) => {
    if (sql.includes("rate_limits")) {return one({ hits: 1 });}
    if (sql.includes("SET consumed_at = NULL")) {state.released += 1; return { rows: [], rowCount: 0 };}
    if (sql.includes("UPDATE approvals")) {return one({ id: APPROVAL, fresh: true });}
    if (sql.includes("INSERT INTO idempotency_keys")) {
      if (state.fault === "keyInsert") {throw new Error("key store down");}
      if (state.held) {return { rows: [], rowCount: 0 };}
      state.held = true;
      return one({ id: "idem" });
    }
    if (sql.includes("DELETE FROM idempotency_keys")) {state.held = false;}
    if (sql.includes("FROM users") && sql.includes("display_name")) {
      return one({ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", created_at: NOW, company_id: COMPANY, company_role: "owner" });
    }
    if (sql.includes("JOIN companies c ON c.id = m.company_id")) {return one({ id: COMPANY, name: "Company", role: "owner" });}
    if (sql.includes("SELECT 1") && sql.includes("company_members")) {return one({ ok: 1 });}
    if (sql.includes("SELECT status FROM job_postings")) {return one({ status: "OPEN" });}
    if (sql.includes("SELECT id, revision, closed_at FROM job_postings")) {return one({ id: POSTING, revision: 1, closed_at: null });}
    if (sql.includes("UPDATE job_postings")) {
      state.routeRuns += 1;
      if (state.fault === "route") {throw new Error("database down");}
      if (state.fault === "internal") {throw new HttpError(500, "INTERNAL", "internal error");}
      if (state.fault === "outside") {throw new HttpError(502, "PROVIDER_ERROR", "provider failed");}
    }
    return { rows: [], rowCount: 0 };
  };
  const post = (headers: Record<string, string>) => {
    resetLimits();
    return handle(new Request(`https://core.example${PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": KEY, "x-request-id": "req_trace", ...headers },
      body: JSON.stringify({ expectedRevision: 1 }),
    }), env, { query, now: () => new Date(NOW), capture: (error) => { captured.push(error); } });
  };
  return { state, lines, captured, post };
};

const bearer = { authorization: `Bearer ${TOKEN}` };
const actAs = { "x-push-internal-secret": SECRET, "x-push-act-as": USER, "x-push-company": COMPANY, "x-push-approval": APPROVAL };

const assertReportedOnce = async (res: Response, seen: ReturnType<typeof setup>) => {
  assert.equal(res.status, 500);
  assert.equal(await res.text(), BODY);
  assert.deepEqual(seen.lines.map(({ event, path, request_id }) => ({ event, path, request_id })),
    [{ event: "request_error", path: PATH, request_id: "req_trace" }]);
  assert.equal(seen.captured.length, 1);
};

test("a POST whose route throws is reported once and frees its key", async (t) => {
  const seen = setup(t);
  seen.state.fault = "route";
  await assertReportedOnce(await seen.post(bearer), seen);
  assert.equal(seen.state.held, false);
  await seen.post(bearer);
  assert.equal(seen.state.routeRuns, 2, "the same key runs the route again");
});

test("a POST whose key cannot be stored is reported once", async (t) => {
  const seen = setup(t);
  seen.state.fault = "keyInsert";
  await assertReportedOnce(await seen.post(bearer), seen);
  assert.equal(seen.state.routeRuns, 0);
});

test("an approved POST that throws is reported once and keeps its card spent", async (t) => {
  const seen = setup(t);
  seen.state.fault = "route";
  await assertReportedOnce(await seen.post(actAs), seen);
  assert.equal(seen.state.released, 0);
});

test("an approved POST whose key cannot be stored is reported once and gives its card back", async (t) => {
  const seen = setup(t);
  seen.state.fault = "keyInsert";
  await assertReportedOnce(await seen.post(actAs), seen);
  assert.equal(seen.state.released, 1);
});

test("a POST that ends in a thrown INTERNAL error is reported once", async (t) => {
  const seen = setup(t);
  seen.state.fault = "internal";
  await assertReportedOnce(await seen.post(bearer), seen);
  assert.equal(seen.state.held, false);
});

test("a POST an outside service refused gets one log line and no report", async (t) => {
  const seen = setup(t);
  seen.state.fault = "outside";
  const res = await seen.post(bearer);
  assert.equal(res.status, 502);
  assert.deepEqual(seen.lines.map(({ event, path, request_id, code }) => ({ event, path, request_id, code })),
    [{ event: "request_refused", path: PATH, request_id: "req_trace", code: "PROVIDER_ERROR" }]);
  assert.equal(seen.captured.length, 0);
});
