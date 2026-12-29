import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const NOTE = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-10-22T00:00:00Z");

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const env = (): CoreEnv => ({
  APP_ENV: "production",
  INTERNAL_JOB_TOKEN: "job-secret",
  QUEUE_BACKEND: "redis",
  DISPATCH_ORIGIN: "",
});

const request = () => new Request("https://core.example/api/v1/internal/notifications/doc-done", {
  method: "POST",
  headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
  body: JSON.stringify({
    userId: USER,
    jobId: JOB,
    notificationId: NOTE,
    title: "서류가 준비됐어요",
    body: "이력서",
    target: { kind: "document", id: "doc-1" },
  }),
});

const recording = (jobStatus?: string, stored?: { title: string; body: string }, gone = false) => {
  const claimed = new Set<string>();
  const jobs: Array<Array<unknown>> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("INSERT INTO notification_dedupes")) {
      const key = String(params[0]);
      if (claimed.has(key)) {return { rows: [], rowCount: 0 };}
      claimed.add(key);
      return { rows: [{ dedupe_key: key }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO ai_jobs")) {
      jobs.push(params);
      return { rows: [{ id: String(params[0]), queue: String(params[2]) }], rowCount: 1 };
    }
    if (stored && sql.includes("SELECT title, body FROM notifications")) {return { rows: [stored], rowCount: 1 };}
    if (jobStatus && sql.includes("FROM ai_jobs")) {return { rows: [{ status: jobStatus }], rowCount: 1 };}
    if (sql.includes("FROM users")) {return gone ? { rows: [], rowCount: 0 } : { rows: [{ id: USER }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  return { query, jobs, claimed };
};

test("doc-done claims its job key and reuses the notification row", async () => {
  resetLimits();
  const rec = recording();
  const deps: Deps = { query: rec.query, now: () => NOW, fetch: async () => new Response("{}", { status: 200 }) };
  const first = await handle(request(), env(), deps);
  const second = await handle(request(), env(), deps);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const firstBody = await jsonOf<{ data: { id: string | null } }>(first);
  const secondBody = await jsonOf<{ data: { id: string | null } }>(second);
  assert.equal(firstBody.data.id, NOTE);
  assert.equal(secondBody.data.id, null);
  assert.equal(rec.jobs.length, 1);
  assert.equal(rec.claimed.has(`doc-done:${JOB}`), true);
  const payload = JSON.parse(String(rec.jobs[0][7]));
  assert.equal(payload.notificationId, NOTE);
  assert.equal(payload.kind, "AI_DONE");
  assert.deepEqual(payload.target, { kind: "document", id: "doc-1" });
});

test("doc-done for a job its user stopped claims and sends nothing", async () => {
  resetLimits();
  const rec = recording("CANCELLED");
  const deps: Deps = { query: rec.query, now: () => NOW, fetch: async () => new Response("{}", { status: 200 }) };
  const res = await handle(request(), env(), deps);
  assert.equal(res.status, 201);
  assert.equal((await jsonOf<{ data: { id: string | null } }>(res)).data.id, null);
  assert.equal(rec.claimed.size, 0);
  assert.equal(rec.jobs.length, 0);
});

test("doc-done sends the title and body already stored for an English reader", async () => {
  resetLimits();
  const rec = recording(undefined, { title: "The document is ready", body: "Resume" });
  const deps: Deps = { query: rec.query, now: () => NOW, fetch: async () => new Response("{}", { status: 200 }) };
  const res = await handle(request(), env(), deps);
  assert.equal(res.status, 201);
  const payload = JSON.parse(String(rec.jobs[0][7]));
  assert.equal(payload.title, "The document is ready");
  assert.equal(payload.body, "Resume");
});

test("doc-done for a deleted account claims and sends nothing", async () => {
  resetLimits();
  const rec = recording(undefined, undefined, true);
  const deps: Deps = { query: rec.query, now: () => NOW, fetch: async () => new Response("{}", { status: 200 }) };
  const res = await handle(request(), env(), deps);
  assert.equal(res.status, 201);
  assert.equal((await jsonOf<{ data: { id: string | null } }>(res)).data.id, null);
  assert.equal(rec.claimed.size, 0);
  assert.equal(rec.jobs.length, 0);
});
