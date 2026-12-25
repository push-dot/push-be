import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv, Query } from '../src/handler.ts';
import { complete } from "./fakes.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const CONV = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const JOB = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const COMPANY = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const START = Date.parse("2026-10-18T00:00:00Z");
const READ_MS = 2000;

const env = (): FrontEnv => ({
  DATABASE_URL: "postgres://example",
  CORE: {
    async fetch() {
      return Response.json({ data: { result: { value: { jobId: JOB } } } }, { status: 202 });
    },
  },
  APP_ENV: "production",
  MANAGED_AI: "1",
  SSE_MAX_POLLS: "20",
});

/** A conversation whose job sends one token on every read; each read takes READ_MS of the fake clock. */
const chat = (companyId: string | null) => {
  const state = { at: START, reads: 0, checks: [] as Array<{ after: number; reader: unknown }>, member: true };
  const query: Query = async (sql, params) => {
    if (sql.includes("chat_events")) {
      state.reads += 1;
      state.at += READ_MS;
      return [{ id: state.reads, type: "token", payload: { text: `t${state.reads}` } }];
    }
    if (sql.includes("AS member")) {
      state.checks.push({ after: state.at - START, reader: params?.[1] });
      return [{ company_id: companyId, member: companyId === null || state.member }];
    }
    if (sql.includes("access_tokens")) {
      return [{
        id: USER, display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
        expires_at: "2099-01-01T00:00:00Z", hits: 1,
        conversation_id: CONV, conversation_company_id: companyId, job_id: JOB,
      }];
    }
    if (sql.includes("FROM conversations")) {return [{ conversation_id: CONV, conversation_company_id: companyId, job_id: JOB }];}
    return [];
  };
  const deps: Deps = { query: complete(query), sleep: async () => {}, now: () => new Date(state.at) };
  return { state, deps };
};

const open = async (deps: Deps, send = false): Promise<string> => {
  const url = `https://push-be.example/api/v1/conversations/${CONV}/messages/stream`;
  const request = send
    ? new Request(url, { method: "POST", headers: { authorization: "Bearer secret-token" }, body: "{}" })
    : new Request(`${url}/active`, { headers: { authorization: "Bearer secret-token" } });
  const res = await handle(request, env(), deps);
  assert.equal(res.status, 200);
  return res.text();
};

const removedAfterStart = async (send: boolean, reader: string | null) => {
  resetLimits();
  const { state, deps } = chat(COMPANY);
  state.member = false;
  const text = await open(deps, send);
  assert.equal(state.reads, 5);
  assert.deepEqual(state.checks, [{ after: 10_000, reader }]);
  assert.ok(text.includes('"t5"'));
  assert.ok(!text.includes('"t6"'));
  assert.ok(!text.includes('"error"'));
};

test("an open company stream closes within 10 seconds of the reader leaving the company", async () => {
  await removedAfterStart(false, USER);
});

test("the stream of a send into a company conversation closes the same way", async () => {
  await removedAfterStart(true, null);
});

test("a stream opened with a session already known closes the same way", async () => {
  resetLimits();
  const { state, deps } = chat(COMPANY);
  await open(deps);
  Object.assign(state, { reads: 0, checks: [], member: false });
  const from = state.at;
  const text = await open(deps);
  assert.equal(state.reads, 5);
  assert.deepEqual(state.checks.map((check) => check.after - (from - START)), [10_000]);
  assert.ok(!text.includes('"t6"'));
});

test("a member keeps reading and is asked again every 10 seconds", async () => {
  resetLimits();
  const { state, deps } = chat(COMPANY);
  await open(deps);
  assert.equal(state.reads, 20);
  assert.deepEqual(state.checks.map((check) => check.after), [10_000, 20_000, 30_000]);
});

test("the stream of a personal conversation makes no membership read", async () => {
  resetLimits();
  const { state, deps } = chat(null);
  await open(deps);
  assert.equal(state.reads, 20);
  assert.deepEqual(state.checks, []);
});

test("the stream of a send into a personal conversation asks once, after 10 seconds", async () => {
  resetLimits();
  const { state, deps } = chat(null);
  await open(deps, true);
  assert.equal(state.reads, 20);
  assert.deepEqual(state.checks.map((check) => check.after), [10_000]);
});
