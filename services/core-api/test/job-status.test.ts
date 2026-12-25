import assert from "node:assert/strict";
import { test } from "node:test";

import type { Row } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";
import { jobOutcome } from "../src/routes/job-status.ts";

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

const USER = "12345678-1234-5678-1234-567812345678";
const JOB = "abababab-abab-4bab-8bab-abababababab";
const DOC = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const POSTING = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const EVIDENCE = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const KEY = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const NOW = new Date("2026-10-22T00:00:00Z");

const env: CoreEnv = { APP_ENV: "production" };

const authRow = {
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan: "FREE",
  created_at: "2026-01-02T03:04:05Z",
  token_expires_at: "2099-01-01T00:00:00Z",
};


const scripted = (rows: (sql: string, params: Array<unknown>) => Row | null, sqls: Array<string> = []): Deps => ({
  now: () => NOW,
  query: async (sql, params = []) => {
    sqls.push(sql);
    if (sql.includes("access_tokens")) {return { rows: [authRow], rowCount: 1 };}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem" }], rowCount: 1 };}
    if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 1 };}
    const row = rows(sql, params);
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  },
});

const funded = (sql: string, params: Array<unknown>): Row | null => {
  if (sql.includes("ai_transfer_at")) {return { reference_data: true };}
  if (sql.includes("count(*)") && sql.includes("FROM ai_jobs")) {return { n: 0 };}
  if (sql.includes("idempotency_key") && sql.includes("FROM ai_jobs")) {return null;}
  if (sql.includes("billing_ledger")) {return { balance_after: "100000000" };}
  if (sql.includes("ai_usage")) {return { settled: "0" };}
  if (sql.includes("SUM") && sql.includes("credit_reservations")) {return { reserved: "0" };}
  if (sql.includes("INSERT INTO ai_jobs")) {return { id: String(params[0]), queue: String(params[2]) };}
  return null;
};

const request = (method: string, path: string, body?: unknown) => new Request("https://core.example" + path, {
  method,
  headers: { authorization: "Bearer t", "idempotency-key": KEY, "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

test("job status hides other users' jobs with 404", async () => {
  resetLimits();
  const params: Array<Array<unknown>> = [];
  const res = await handle(request("GET", `/api/v1/ai/jobs/${JOB}`), env, scripted((sql, p) => {
    if (sql.includes("FROM ai_jobs")) {params.push(p);}
    return null;
  }));
  assert.equal(res.status, 404);
  assert.deepEqual(params[0], [JOB, USER]);
});

test("job status returns the owner's job body", async () => {
  resetLimits();
  const res = await handle(request("GET", `/api/v1/ai/jobs/${JOB}`), env, scripted((sql) => {
    if (!sql.includes("FROM ai_jobs")) {return null;}
    return {
      id: JOB,
      type: "fit",
      status: "DONE",
      payload: { progress: { step: 2 } },
      result: { fitScore: 80 },
      error: null,
      created_at: "2026-10-22T00:00:00Z",
      updated_at: "2026-10-22T00:00:01Z",
    };
  }));
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Row }>(res);
  assert.equal(body.data.status, "DONE");
  assert.deepEqual(body.data.result, { fitScore: 80 });
  assert.deepEqual(body.data.progress, { step: 2 });
});

test("posting fit returns 202 with jobId on the document queue", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(request("POST", `/api/v1/postings/${POSTING}/fit`, { documentId: DOC }), env, scripted((sql, p) => {
    if (sql.includes("FROM documents d JOIN job_postings")) {return { id: DOC };}
    return funded(sql, p);
  }, sqls));
  assert.equal(res.status, 202);
  const body = await readJson<{ data: { jobId: string } }>(res);
  assert.match(body.data.jobId, /^[0-9a-f-]{36}$/);
  assert.ok(sqls.some((sql) => sql.includes("INSERT INTO outbox")));
});

test("posting fit without the AI transfer agreement is 403 and enqueues nothing", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(request("POST", `/api/v1/postings/${POSTING}/fit`, { documentId: DOC }), env, scripted((sql, p) => (
    sql.includes("FROM documents d JOIN job_postings") ? { id: DOC }
      : sql.includes("ai_transfer_at") ? { reference_data: false } : funded(sql, p)), sqls));
  assert.equal(res.status, 403);
  assert.equal((await readJson<{ error: { code: string } }>(res)).error.code, "CONSENT_REQUIRED");
  assert.ok(!sqls.some((sql) => sql.includes("INSERT INTO ai_jobs")));
});

test("posting fit for someone else's document is 404 and enqueues nothing", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(request("POST", `/api/v1/postings/${POSTING}/fit`, { documentId: DOC }), env, scripted(funded, sqls));
  assert.equal(res.status, 404);
  assert.equal(sqls.some((sql) => sql.includes("INSERT INTO ai_jobs")), false);
});

test("document generate returns 202 with jobId and keeps the request body for the worker", async () => {
  resetLimits();
  const payloads: Array<string> = [];
  const res = await handle(request("POST", `/api/v1/documents/${DOC}/generate`, {
    expectedRevision: 3,
    evidenceIds: [EVIDENCE],
  }), env, scripted((sql, p) => {
    if (sql.includes("FROM documents WHERE id")) {return { id: DOC };}
    if (sql.includes("INSERT INTO ai_jobs")) {payloads.push(String(p[7]));}
    return funded(sql, p);
  }));
  assert.equal(res.status, 202);
  assert.deepEqual(JSON.parse(payloads[0]), {
    documentId: DOC,
    kind: "generate",
    body: { expectedRevision: 3, evidenceIds: [EVIDENCE] },
  });
});

test("document generate rejects a missing expectedRevision with 400", async () => {
  resetLimits();
  const res = await handle(request("POST", `/api/v1/documents/${DOC}/generate`, { evidenceIds: [] }), env, scripted(funded));
  assert.equal(res.status, 400);
});

test("a fit job over the queue threshold is queued at once and says how many are ahead", async () => {
  resetLimits();
  const sqls: Array<string> = [];
  const res = await handle(request("POST", `/api/v1/postings/${POSTING}/fit`, { documentId: DOC }), env, scripted((sql, p) => {
    if (sql.includes("FROM documents d JOIN job_postings")) {return { id: DOC };}
    if (sql.includes("count(*)")) {return { n: 10_000 };}
    return funded(sql, p);
  }, sqls));
  assert.equal(res.status, 202);
  const body = await readJson<{ data: { jobId: string; status: string; ahead: number; retryAfterSec: number } }>(res);
  assert.match(body.data.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(body.data.status, "QUEUED");
  assert.equal(body.data.ahead, 10_000);
  assert.equal(typeof body.data.retryAfterSec, "number");
  const insert = sqls.find((sql) => sql.includes("INSERT INTO ai_jobs")) || "";
  assert.doesNotMatch(insert, /run_after/);
});

test("job outcome maps each status and a waiting result", () => {
  assert.equal(jobOutcome("QUEUED", null), null);
  assert.equal(jobOutcome("RUNNING", null), null);
  assert.equal(jobOutcome("RETRY", null), null);
  assert.equal(jobOutcome("DONE", null), "succeeded");
  assert.equal(jobOutcome("DONE", { fitScore: 80 }), "succeeded");
  assert.equal(jobOutcome("DONE", { awaiting: "input" }), "interrupted");
  assert.equal(jobOutcome("DONE", { awaiting: true }), "interrupted");
  assert.equal(jobOutcome("DONE", { awaiting: false }), "succeeded");
  assert.equal(jobOutcome("DONE", ["awaiting"]), "succeeded");
  assert.equal(jobOutcome("FAILED", null), "failed");
  assert.equal(jobOutcome("DEAD", null), "failed");
  assert.equal(jobOutcome("CANCELLED", null), "cancelled");
});

const jobStatus = async (status: string, result: Row[string] = null): Promise<Row> => {
  resetLimits();
  const res = await handle(request("GET", `/api/v1/ai/jobs/${JOB}`), env, scripted((sql) => {
    if (!sql.includes("FROM ai_jobs")) {return null;}
    return {
      id: JOB,
      type: "fit",
      status,
      payload: null,
      result,
      error: null,
      created_at: "2026-10-22T00:00:00Z",
      updated_at: "2026-10-22T00:00:01Z",
    };
  }));
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Row }>(res);
  return body.data;
};

test("job status has no outcome or endedAt while the job is active", async () => {
  const body = await jobStatus("RUNNING");
  assert.equal(body.outcome, null);
  assert.equal(body.endedAt, null);
});

test("job status reports outcome and endedAt once the job ended", async () => {
  const done = await jobStatus("DONE", { fitScore: 80 });
  assert.equal(done.outcome, "succeeded");
  assert.equal(done.endedAt, "2026-10-22T00:00:01Z");
  const waiting = await jobStatus("DONE", { awaiting: "input" });
  assert.equal(waiting.outcome, "interrupted");
  assert.equal(waiting.endedAt, "2026-10-22T00:00:01Z");
});
