import assert from "node:assert/strict";
import { test } from "node:test";

import { handle as handleCode } from "../../code-api/src/handler.ts";
import { verifyCodeRequest } from "../../code-api/src/hmac.ts";
import { MemoryNonceStore } from "../../code-api/src/nonce.ts";
import { localHost, SessionRuntime } from "../../code-api/src/session.ts";
import { MemoryStore } from "../../code-api/src/store.ts";
import { MockRunner } from "../../code-api/test/mock-runner.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const CONV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const APPROVAL = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NOW = new Date("2026-12-12T00:00:00.000Z");
const SECRET = "code-test-secret";
const OPTIONS = JSON.stringify([
  { id: "start_code", label: "Code 세션에서 진행" },
  { id: "reject", label: "닫기" },
]);

type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];

const rows = (list: Array<Row>) => ({ rows: list, rowCount: list.length });

function fake(plan: string) {
  const state = {
    status: "PENDING",
    optionId: null as string | null,
    decidedBy: null as string | null,
    jobs: 0,
  };
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("access_tokens")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan, created_at: "2026-01-02T03:04:05Z", token_expires_at: "2099-01-01T00:00:00Z" }]);
    }
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("user_consents")) {return rows([{ reference_data: true }]);}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return rows([{ id: "idem" }]);}
    if (sql.includes("FROM users") && sql.includes("display_name")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan, created_at: NOW.toISOString() }]);
    }
    if (sql.startsWith("SELECT id, status, kind, options, job_id, expires_at")) {
      return rows(params[2] === USER ? [{
        id: APPROVAL, status: state.status, kind: "TOOL_ACTION", options: OPTIONS, job_id: "job-1", expires_at: "2026-12-13T00:00:00Z",
        option_id: state.optionId, decided_by: state.decidedBy,
      }] : []);
    }
    if (sql.startsWith("UPDATE approvals SET status = 'PENDING'")) {
      state.status = "PENDING";
      return rows([]);
    }
    if (sql.startsWith("UPDATE approvals SET status = $1")) {
      if (state.status !== "PENDING") {return rows([]);}
      state.status = String(params[0]);
      state.optionId = String(params[1]);
      state.decidedBy = String(params[3]);
      return rows([{ id: APPROVAL }]);
    }
    if (sql.includes("INSERT INTO chat_jobs")) {
      state.jobs += 1;
      return rows([{ job_id: "job-new" }]);
    }
    return rows([]);
  };
  return { query, state };
}

const request = (optionId = "start_code", headers: Record<string, string> = {}): Request => new Request(`https://core.example/api/v1/conversations/${CONV}/approvals/${APPROVAL}`, {
  method: "POST",
  headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", ...headers },
  body: JSON.stringify({ optionId }),
});

test("start_code opens a signed code session and does not resume the bot", async () => {
  resetLimits();
  const db = fake("PRO");
  const seen: Array<Request> = [];
  const env: CoreEnv = {
    APP_ENV: "production",
    CODE_ENABLED: "true",
    OPENROUTER_PROVISIONING_KEY: "made-up",
    CODE_HMAC_SECRET: SECRET,
    CODE: {
      fetch: async (input) => {
        seen.push(input);
        return new Response(JSON.stringify({ data: { id: "99999999-9999-4999-8999-999999999999", path: "/code/99999999-9999-4999-8999-999999999999" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    },
  };
  const deps: Deps = { query: db.query, now: () => NOW };
  const res = await handle(request(), env, deps);
  assert.equal(res.status, 200);
  const body: { data: { optionId: string; status: string; codeSession: { id: string; path: string }; jobId?: string } } = await res.json();
  assert.equal(body.data.optionId, "start_code");
  assert.equal(body.data.status, "APPROVED");
  assert.equal(body.data.codeSession.path, "/code/99999999-9999-4999-8999-999999999999");
  assert.equal(body.data.jobId, undefined);
  assert.equal(db.state.jobs, 0);
  assert.equal(db.state.status, "APPROVED");
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("code-api was not called");}
  assert.equal(new URL(forwarded.url).pathname, "/internal/code/sessions");
  const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
  assert.ok(!(verified instanceof Response));
  if (verified instanceof Response) {return;}
  assert.equal(verified.audience, "internal");
  assert.equal(verified.userId, USER);
  assert.equal(verified.plan, "PRO");
  assert.equal(JSON.parse(verified.rawBody).prompt, "Code 세션에서 진행");
});

test("an English request continues in Code", async () => {
  resetLimits();
  const db = fake("PRO");
  const seen: Array<Request> = [];
  const env: CoreEnv = {
    APP_ENV: "production",
    CODE_ENABLED: "true",
    OPENROUTER_PROVISIONING_KEY: "made-up",
    CODE_HMAC_SECRET: SECRET,
    CODE: {
      fetch: async (input) => {
        seen.push(input);
        return new Response(JSON.stringify({ data: { id: "99999999-9999-4999-8999-999999999999", path: "/code/99999999-9999-4999-8999-999999999999" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    },
  };
  const res = await handle(request("start_code", { "accept-language": "en" }), env, { query: db.query, now: () => NOW });
  assert.equal(res.status, 200);
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("code-api was not called");}
  const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
  assert.ok(!(verified instanceof Response));
  if (verified instanceof Response) {return;}
  assert.equal(JSON.parse(verified.rawBody).prompt, "Continue in Code");
});

test("FREE cannot start a code session and the card stays pending", async () => {
  resetLimits();
  const db = fake("FREE");
  let called = 0;
  const env: CoreEnv = {
    APP_ENV: "production",
    CODE_ENABLED: "true",
    OPENROUTER_PROVISIONING_KEY: "made-up",
    CODE_HMAC_SECRET: SECRET,
    CODE: { fetch: async () => { called += 1; return new Response("{}", { status: 201 }); } },
  };
  const res = await handle(request(), env, { query: db.query, now: () => NOW });
  assert.equal(res.status, 403);
  const err: { error: { code: string } } = await res.json();
  assert.equal(err.error.code, "PLAN_REQUIRED");
  assert.equal(called, 0);
  assert.equal(db.state.status, "PENDING");
  assert.equal(db.state.jobs, 0);
});

test("a missing code-api rolls the approval back", async () => {
  resetLimits();
  const db = fake("ULTRA");
  const res = await handle(request(), { APP_ENV: "production", CODE_ENABLED: "true", OPENROUTER_PROVISIONING_KEY: "made-up" }, { query: db.query, now: () => NOW });
  assert.equal(res.status, 503);
  assert.equal(db.state.status, "PENDING");
  assert.equal(db.state.jobs, 0);
});

test("on production Code is off for every plan until CODE_ENABLED, and the card stays pending", async () => {
  for (const plan of ["FREE", "PRO"]) {
    resetLimits();
    const db = fake(plan);
    let called = 0;
    const res = await handle(request(), {
      APP_ENV: "production", CODE_HMAC_SECRET: SECRET,
      CODE: { fetch: async () => { called += 1; return new Response("{}", { status: 201 }); } },
    }, { query: db.query, now: () => NOW });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /CODE_UNAVAILABLE/);
    assert.equal(called, 0);
  }
});

/** code-api itself, behind the CODE binding, so the sessions it keeps can be counted. */
const realCodeApi = () => {
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, new MockRunner(), () => NOW, { secret: SECRET, fetchImpl: fetch, nowMs: () => NOW.getTime(), origin: "" });
  const env: CoreEnv = {
    APP_ENV: "production", CODE_ENABLED: "true", OPENROUTER_PROVISIONING_KEY: "made-up", CODE_HMAC_SECRET: SECRET,
    CODE: {
      fetch: async (input) => handleCode(input, { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" }, {
        termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null,
        store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
      }),
    },
  };
  return { env, sessions: async () => (await store.listSessions(USER, 10)).length };
};

test("the same start_code answer on an answered card opens its session again, not a second one", async () => {
  resetLimits();
  const db = fake("PRO");
  const api = realCodeApi();
  const deps: Deps = { query: db.query, now: () => NOW };
  const answered = async (): Promise<string> => {
    const res = await handle(request(), api.env, deps);
    assert.equal(res.status, 200);
    const body: { data: { codeSession: { id: string } } } = await res.json();
    return body.data.codeSession.id;
  };
  assert.equal(await answered(), await answered());
  assert.equal(await api.sessions(), 1);
  const other = await handle(request("reject"), api.env, deps);
  assert.equal(other.status, 409);
  assert.match(await other.text(), /APPROVAL_ALREADY_RESOLVED/);
});

test("a card a stop left answered with no session opens one, for the person who answered", async () => {
  resetLimits();
  const db = fake("PRO");
  const api = realCodeApi();
  Object.assign(db.state, { status: "APPROVED", optionId: "start_code", decidedBy: "99999999-9999-4999-8999-999999999999" });
  assert.equal((await handle(request(), api.env, { query: db.query, now: () => NOW })).status, 409);
  db.state.decidedBy = USER;
  assert.equal((await handle(request(), api.env, { query: db.query, now: () => NOW })).status, 200);
  assert.equal(await api.sessions(), 1);
});
