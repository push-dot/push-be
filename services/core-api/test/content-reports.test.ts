// The report route on the in-memory fake: what it asks and what it answers. The rules are tested on Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { postJson, recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const TARGET = "bbbbbbbb-0000-4000-8000-000000000002";
const AUTHOR = "aaaaaaaa-0000-4000-8000-000000000001";

const run = async (answer: (sql: string) => Array<Row> | null, body: { targetType: string; targetId: string; reason: string } = { targetType: "post", targetId: TARGET, reason: "spam" }) => {
  resetLimits();
  const { calls, query } = recorder(answer);
  const res = await handle(postJson("/api/v1/me/content-reports", body, crypto.randomUUID()), { APP_ENV: "production" }, { query, now: () => new Date("2026-12-25T00:00:00Z") });
  return { status: res.status, inserted: calls.some((c) => c.sql.startsWith("INSERT INTO content_reports")) };
};
const found = (extra: (sql: string) => Array<Row> | null = () => null) => (sql: string) => extra(sql)
  ?? (sql.startsWith("SELECT t.user_id AS author") ? [{ author: AUTHOR, above: AUTHOR }] : sql.startsWith("INSERT INTO content_reports") ? [{ id: "r1" }] : null);

test("a report is 201, its repeat 200, and nothing is stored for what is hidden, missing, bad or over the limit", async () => {
  assert.deepEqual(await run(found()), { status: 201, inserted: true });
  assert.deepEqual(await run(found((sql) => (sql.startsWith("SELECT id FROM content_reports") ? [{ id: "r0" }] : null))), { status: 200, inserted: false });
  assert.deepEqual(await run(() => null), { status: 404, inserted: false });
  assert.deepEqual(await run(found((sql) => (sql.startsWith("SELECT 1 AS blocked") ? [{ blocked: 1 }] : null))), { status: 404, inserted: false });
  assert.deepEqual(await run(found((sql) => (sql.startsWith("SELECT count(*)::int AS n FROM content_reports") ? [{ n: 20 }] : null))), { status: 429, inserted: false });
  assert.deepEqual(await run(found(), { targetType: "bot", targetId: TARGET, reason: "spam" }), { status: 400, inserted: false });
});
