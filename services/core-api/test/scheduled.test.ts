import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@neondatabase/serverless";

import worker, { neonTransaction } from "../src/index.ts";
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
  for (const path of ["notifications/run", "billing/toss-renew"]) {
    assert.ok(errors.some((line) => line.includes(`scheduled job ${path} failed with status 503`)), path);
  }
});

test("the daily cron runs the orphan sweep and memory tidy", async () => {
  const errors = await runScheduled({ APP_ENV: "production", FILES: new MemoryBucket() }, "45 3 * * *");
  assert.deepEqual(errors.map((line) => line.replace(/ at .*/, "")), [
    "scheduled orphan sweep threw: Error",
    "scheduled job memory-tidy/run failed with status 503",
  ]);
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
