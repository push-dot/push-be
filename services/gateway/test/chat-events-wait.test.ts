// The stream's waiting read: when it pauses, when it does not, and what it does without the function.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv, Query } from '../src/handler.ts';
import { complete } from "./fakes.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const JOB = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const WAITED = [{ id: null, type: null, payload: null }];
const DONE = [{ id: 9, type: "done", payload: {} }];

type Rows = Awaited<ReturnType<Query>>;

const open = async (events: (sql: string) => Promise<Rows>, polls = 3) => {
  resetLimits();
  const sleeps: Array<number> = [];
  const reads: Array<string> = [];
  const query: Query = async (sql) => {
    if (sql.includes("chat_events")) {
      reads.push(sql.includes("chat_events_wait") ? "wait" : "plain");
      return events(sql);
    }
    return [{ id: USER, display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z", expires_at: "2099-01-01T00:00:00Z", hits: 1, conversation_id: USER, job_id: JOB }];
  };
  const deps: Deps = { query: complete(query), sleep: async (ms) => { sleeps.push(ms); } };
  const env: FrontEnv = {
    DATABASE_URL: "postgres://example", APP_ENV: "production", SSE_MAX_POLLS: String(polls),
    CORE: { async fetch() { throw new Error("core should not be called"); } },
  };
  const res = await handle(new Request(`https://push-be.example/api/v1/conversations/${USER}/messages/stream/active`,
    { headers: { authorization: "Bearer secret-token" } }), env, deps);
  assert.equal(res.status, 200);
  return { res, sleeps, reads };
};

test("a read that waited is followed by the next one without a pause", async () => {
  const { res, sleeps, reads } = await open(async () => WAITED);
  const text = await res.text();
  assert.deepEqual([reads, sleeps], [["wait", "wait", "wait"], []]);
  assert.equal(text.split(": ping").length - 1, 2);
});

test("a read that could not wait is followed by the pauses of before", async () => {
  const { res, sleeps } = await open(async () => []);
  await res.text();
  assert.deepEqual(sleeps, [250, 500]);
});

test("after rows, hidden ones too, the next read is a pause later", async () => {
  let n = 0;
  const hidden = { id: 1, type: "file", payload: { name: "a.md" }, created_at: "2026-10-18T00:00:00Z" };
  const { res, sleeps } = await open(async () => (++n === 1 ? [hidden] : DONE));
  const text = await res.text();
  assert.deepEqual(sleeps, [250]);
  assert.ok(!text.includes("a.md"));
});

test("without the function the stream reads as before, and asks for it once", async () => {
  const { res, sleeps, reads } = await open(async (sql) => {
    if (sql.includes("chat_events_wait")) {throw new Error("function chat_events_wait does not exist");}
    return [];
  });
  const text = await res.text();
  assert.deepEqual(reads, ["wait", "plain", "plain", "plain"]);
  assert.deepEqual(sleeps, [100, 250, 500]);
  assert.ok(!text.includes('"error"'));
});

test("after the app closes no further read starts", async () => {
  let answer: ((rows: Rows) => void) | undefined;
  const { res, reads } = await open(() => new Promise<Rows>((resolve) => { answer = resolve; }));
  const reader = res.body!.getReader();
  await reader.read();
  await reader.cancel();
  answer!(WAITED);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(reads.length, 1);
});
