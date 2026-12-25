import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import { MESSAGES_SQL, STREAM_SQL } from '../src/middleware/ratelimit-sql.ts';
import { CANCEL_SQL } from '../src/routes/conversation-stream.ts';
import type { Deps, FrontEnv, Query } from '../src/handler.ts';

const USER_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const USER_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const COMPANY = "cccccccc-0000-4000-8000-00000000000c";
const CONV = "cccccccc-2222-4222-8222-222222222222";
const JOB = "dddddddd-4444-4444-8444-444444444444";
const NOW = new Date("2026-10-18T00:00:00Z");

const env = (): FrontEnv => ({
  DATABASE_URL: "postgres://example",
  CORE: { async fetch() { throw new Error("core should not be called"); } },
  APP_ENV: "production",
  SSE_MAX_POLLS: "1",
});

type Job = { id: string; userId: string; status: string };

const userRow = (id: string) => ({
  id,
  display_name: id === USER_A ? "Ada" : "Bea",
  locale: "ko",
  created_at: "2026-01-02T03:04:05Z",
  expires_at: "2099-01-01T00:00:00Z",
  is_employer: true,
  company_id: COMPANY,
  company_role: "MEMBER",
  hits: 1,
});

// Applies the cancel statement the way Postgres does: a company member can see
// the conversation, and may stop a job only when the SQL lets any member of a
// company conversation do so.
function queryFor(caller: string, job: Job): Query {
  return async (sql, params = []) => {
    if (sql.startsWith("WITH auth") || (sql.includes("FROM access_tokens") && !sql.startsWith("WITH found"))) {
      return [userRow(caller)];
    }
    if (sql.includes("rate_limits")) {return [{ hits: 1 }];}
    if (!sql.startsWith("WITH found AS")) {return [];}
    const [convId, userId, companyId] = params;
    if (convId !== CONV || companyId !== COMPANY) {return [{ conversation_id: null, job_id: null, mine: null }];}
    const active = job.status === "PENDING" || job.status === "RUNNING";
    if (!sql.includes("UPDATE chat_jobs")) {
      return [{ conversation_id: CONV, job_id: active ? job.id : null }];
    }
    if (!active) {return [{ conversation_id: CONV, job_id: null, mine: null }];}
    const restricts = !sql.includes("OR found.company_id IS NOT NULL");
    const mine = job.userId === userId;
    if (restricts && !mine) {return [{ conversation_id: CONV, job_id: null, mine: false }];}
    job.status = "CANCELLED";
    return [{ conversation_id: CONV, job_id: job.id, mine: true }];
  };
}

const deps = (query: Query): Deps => ({ query, sleep: async () => {}, now: () => NOW });

const cancel = (user: string, query: Query): Promise<Response> => handle(new Request(
  `https://push-be.example/api/v1/conversations/${CONV}/stream/cancel`,
  { method: "POST", headers: { authorization: `Bearer tok-${user}` } },
), env(), deps(query));

test("any member stops a company conversation's running job", async () => {
  resetLimits();
  const job: Job = { id: JOB, userId: USER_A, status: "RUNNING" };
  const stopped = await cancel(USER_B, queryFor(USER_B, job));
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { data: { jobId: JOB, status: "CANCELLED" } });
  assert.equal(job.status, "CANCELLED");
});

test("CANCEL_SQL keeps personal and bot jobs to their creator", () => {
  assert.match(CANCEL_SQL, /\(j\.user_id = \$2::uuid OR found\.company_id IS NOT NULL\) AS mine/);
  assert.match(CANCEL_SQL, /SELECT id FROM active WHERE mine/);
  assert.match(CANCEL_SQL, /\(company_id IS NULL AND user_id = \$2::uuid\) OR \(\$3::uuid IS NOT NULL AND company_id = \$3::uuid\)/,
    "a company conversation is reached only through current membership, not authorship");
});

test("the first-request reads reach a company conversation only through current membership", () => {
  const rule = /\(company_id IS NULL AND user_id = \(SELECT id FROM live\)\) OR \(company_id IS NOT NULL AND company_id = \(SELECT company_id FROM auth\)\)/;
  assert.match(MESSAGES_SQL, rule);
  assert.match(STREAM_SQL, rule);
  for (const sql of [MESSAGES_SQL, STREAM_SQL]) {
    assert.doesNotMatch(sql, /AND \(user_id = \(SELECT id FROM live\) OR \(company_id IS NOT NULL/, "authorship alone never opens a company conversation");
  }
});

// B's own personal chat, with a running job that A created.
function personalQueryFor(caller: string, job: Job): Query {
  const base = queryFor(caller, job);
  return async (sql, params = []) => {
    if (!sql.startsWith("WITH found AS")) {return base(sql, params);}
    const mine = job.userId === params[1];
    if (sql.includes("WHERE mine") && !mine) {return [{ conversation_id: CONV, job_id: null, mine: false }];}
    job.status = "CANCELLED";
    return [{ conversation_id: CONV, job_id: job.id, mine }];
  };
}

test("in a personal chat another person's running job is a 403, and it keeps running", async () => {
  resetLimits();
  const job: Job = { id: JOB, userId: USER_A, status: "RUNNING" };
  const refused = await cancel(USER_B, personalQueryFor(USER_B, job));
  assert.equal(refused.status, 403);
  const body = await refused.text();
  assert.match(body, /"code": ?"FORBIDDEN"/);
  assert.equal(body.includes(JOB), false, "the other person's job is not named");
  assert.equal(job.status, "RUNNING");
});
