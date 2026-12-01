import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { recorder } from "../test-support/recorder.ts";
import type { Row } from "../test-support/recorder.ts";

const SECRET = "internal-secret-for-tests";
const ENV = { APP_ENV: "production", INTERNAL_API_SECRET: SECRET };
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const EVIDENCE = "e0000000-0000-4000-8000-000000000001";
const DOC = "d0000000-0000-4000-8000-000000000001";
const NOW = () => new Date("2026-10-21T00:00:00Z");

const ingest = (body: unknown, headers: Record<string, string> = { "x-push-internal-secret": SECRET, "x-push-act-as": OWNER }): Request =>
  new Request("https://core.example/api/v1/internal/ingest", {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });

const owned = (sql: string, params: Array<unknown>): Array<Row> | null => {
  if (sql.startsWith("SELECT 1 FROM") && params[1] === OWNER && (params[0] === EVIDENCE || params[0] === DOC)) {return [{ ok: 1 }];}
  if (sql.includes("FROM users WHERE id")) {return [{ id: OWNER, display_name: "Ada", created_at: "2026-01-01T00:00:00Z" }];}
  if (sql.includes("INSERT INTO ai_jobs")) {return [{ id: String(params[0]), queue: String(params[2]) }];}
  return null;
};

const jobOf = (calls: Array<{ sql: string; params: Array<unknown> }>) => calls.find((call) => call.sql.includes("INSERT INTO ai_jobs"));

for (const [field, id] of [["evidenceId", EVIDENCE], ["documentId", DOC]] as const) {
  test(`the ai worker's signed call enqueues ingest for the owner's ${field}`, async () => {
    resetLimits();
    const { calls, query } = recorder(owned);
    const res = await handle(ingest({ [field]: id }), ENV, { query, now: NOW });
    assert.equal(res.status, 202);
    const job = jobOf(calls);
    assert.ok(job);
    assert.equal(job.params[1], "ingest");
    assert.equal(job.params[3], OWNER);
    assert.deepEqual(JSON.parse(String(job.params[7])), { [field]: id });
  });
}

test("another user's evidence is 404 and nothing is enqueued", async () => {
  resetLimits();
  const { calls, query } = recorder(owned);
  const res = await handle(ingest({ evidenceId: EVIDENCE }, {
    "x-push-internal-secret": SECRET, "x-push-act-as": "00000000-0000-4000-8000-0000000000b2",
  }), ENV, { query, now: NOW });
  assert.equal(res.status, 404);
  assert.equal(jobOf(calls), undefined);
});

test("a call without the internal secret or act-as is 401", async () => {
  resetLimits();
  const { calls, query } = recorder(owned);
  const unsigned: Array<Record<string, string>> = [{ "x-push-act-as": OWNER }, { "x-push-internal-secret": "wrong", "x-push-act-as": OWNER }, { "x-push-internal-secret": SECRET }];
  for (const headers of unsigned) {
    const res = await handle(ingest({ evidenceId: EVIDENCE }, headers), ENV, { query, now: NOW });
    assert.equal(res.status, 401);
  }
  assert.equal(jobOf(calls), undefined);
});

test("the body must name exactly one target", async () => {
  resetLimits();
  const { calls, query } = recorder(owned);
  for (const body of [{}, { evidenceId: EVIDENCE, documentId: DOC }, { evidenceId: "not-a-uuid" }]) {
    const res = await handle(ingest(body), ENV, { query, now: NOW });
    assert.equal(res.status, 400);
  }
  assert.equal(jobOf(calls), undefined);
});
