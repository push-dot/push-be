import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Client } from "@neondatabase/serverless";

import worker, { DAILY_CRON, HOURLY_CRON, WATCH_CRON, neonTransaction } from "../src/index.ts";
import { MemoryBucket } from "../test-support/memory-bucket.ts";

const runScheduled = async (env: Parameters<typeof worker.scheduled>[1], cron = "15 * * * *"): Promise<Array<string>> => {
  const errors: Array<string> = [];
  const original = console.error;
  console.error = (...args: Array<unknown>) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const pending: Array<Promise<unknown>> = [];
    await worker.scheduled(
      { cron, scheduledTime: Date.now() },
      env,
      { waitUntil: (promise) => pending.push(promise) },
    );
    await Promise.all(pending);
  } finally {
    console.error = original;
  }
  return errors;
};

test("scheduled jobs log a missing INTERNAL_JOB_TOKEN and each failed job", async () => {
  const errors = await runScheduled({ APP_ENV: "production" });
  assert.ok(errors.some((line) => line.includes("INTERNAL_JOB_TOKEN is not configured")));
  for (const path of ["notifications/run", "billing/toss-renew", "calendar-watch/renew"]) {
    assert.ok(errors.some((line) => line.includes(`scheduled job ${path} failed with status 503`)), path);
  }
});

test("the daily cron runs the orphan sweep and memory tidy", async () => {
  const errors = await runScheduled({ APP_ENV: "production", FILES: new MemoryBucket() }, "45 3 * * *");
  assert.deepEqual(errors.map((line) => line.replace(/ at .*/, "")), [
    "scheduled sign-in repeat purge threw: Error",
    "scheduled orphan sweep threw: Error",
    "scheduled job memory-tidy/run failed with status 503",
  ]);
});

test("wrangler.jsonc has the same three crons for production and staging", () => {
  const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const lists = [...config.matchAll(/"crons": (\[[^\]]*\])/g)].map((match) => match[1]);
  const expected = `["${HOURLY_CRON}", "${DAILY_CRON}", "${WATCH_CRON}"]`;
  assert.deepEqual(lists, [expected, expected]);
});

test("the watch cron asks the two health checks and runs no other job", async (t) => {
  const asked: Array<string> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response("ok");
  });
  const errors = await runScheduled(
    { APP_ENV: "production", DISPATCH_ORIGIN: "https://dispatch.test", AI_ORIGIN: "https://ai.test" }, WATCH_CRON);
  assert.deepEqual(asked.sort(), ["https://ai.test/healthz", "https://dispatch.test/healthz"]);
  // No database here: only the watch itself says so. The hourly and daily jobs would log their own lines.
  assert.deepEqual(errors.map((line) => line.replace(/:.*/, "")), ["server watch could not read its last alert"]);
});

test("a cron that wrangler.jsonc does not have runs nothing", async () => {
  assert.deepEqual(await runScheduled({ APP_ENV: "production" }, "0 0 * * *"), ["scheduled: unknown cron 0 0 * * *"]);
});

test("a failed close after COMMIT still returns the committed result", async (t) => {
  const steps: Array<string> = [];
  t.mock.method(Client.prototype, "connect", async () => undefined);
  t.mock.method(Client.prototype, "query", async (text: string) => {
    steps.push(text);
    return { rows: [], rowCount: 0 };
  });
  t.mock.method(Client.prototype, "end", async () => {
    throw new Error("socket already closed");
  });
  const out = await neonTransaction("postgres://user:pass@db.test/app")(async () => "done");
  assert.equal(out, "done");
  assert.deepEqual(steps, ["BEGIN", "COMMIT"]);
});

test("the hourly close of stranded runs still runs when the settlement fails", async () => {
  const errors = await runScheduled({ APP_ENV: "production" });
  assert.ok(errors.some((line) => line.startsWith("scheduled run settlement threw")));
  assert.ok(errors.some((line) => line.startsWith("scheduled stranded run close threw")));
});
