// The edit routes on the in-memory fake: what they write and what they refuse. The rules are tested on Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { USER, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const POST = "bbbbbbbb-0000-4000-8000-000000000002";
const COMMENT = "cccccccc-0000-4000-8000-000000000003";

const run = async (path: string, body: { title?: string; body?: string }, answer: (sql: string) => Array<Row> | null) => {
  resetLimits();
  const { calls, query } = recorder(answer);
  const res = await handle(new Request(`https://core.example/api/v1${path}`, {
    method: "PATCH", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify(body),
  }), { APP_ENV: "production" }, { query, now: () => new Date("2026-12-25T00:00:00Z") });
  return { status: res.status, writes: calls.filter((c) => c.sql.startsWith("UPDATE ")).map((c) => c.sql.split(" ")[1]) };
};

const stored = (owner: string) => (sql: string): Array<Row> | null => {
  if (sql.startsWith("SELECT id, user_id FROM posts")) {return [{ id: POST, user_id: owner }];}
  if (sql.startsWith("SELECT id FROM posts")) {return [{ id: POST }];}
  if (sql.startsWith("SELECT user_id, category")) {return [{ user_id: owner, category: "dev", title: "t", body: "b", image_keys: [] }];}
  if (sql.startsWith("SELECT c.id")) {return [{ id: COMMENT, user_id: owner, body: "b", created_at: "2026-12-24T00:00:00Z" }];}
  return sql.startsWith("SELECT p.id") ? [{ id: POST, user_id: owner, created_at: "2026-12-24T00:00:00Z" }] : null;
};

test("a post edit writes the post and blanks the stored answer, and writes nothing when nothing changes", async () => {
  assert.deepEqual(await run(`/posts/${POST}`, { title: "new" }, stored(USER)), { status: 200, writes: ["posts", "idempotency_keys"] });
  assert.deepEqual(await run(`/posts/${POST}`, { title: "t" }, stored(USER)), { status: 200, writes: [] });
  assert.deepEqual(await run(`/posts/${POST}`, {}, stored(USER)), { status: 400, writes: [] });
  assert.deepEqual(await run(`/posts/${POST}`, { title: "new" }, stored("someone")), { status: 403, writes: [] });
});

test("a comment edit writes the comment, its notices, waiting jobs and stored answer", async () => {
  const path = `/posts/${POST}/comments/${COMMENT}`;
  assert.deepEqual(await run(path, { body: "new" }, stored(USER)), { status: 200, writes: ["post_comments", "notifications", "ai_jobs", "idempotency_keys"] });
  assert.deepEqual(await run(path, { body: "b" }, stored(USER)), { status: 200, writes: [] });
  assert.deepEqual(await run(path, { body: "new" }, stored("someone")), { status: 403, writes: [] });
});
