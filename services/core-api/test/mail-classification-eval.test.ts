import assert from "node:assert/strict";
import { test } from "node:test";

import { runMailEval } from "../eval/mail/run.ts";

const SAFE_ENV = {
  ...process.env,
  APP_ENV: "test",
  DATABASE_URL: "postgres://push:push@localhost:5432/push?sslmode=disable",
  EVAL_USER_ID: "88888888-8888-4888-8888-888888888888",
};

test("X-02 Korean mail eval keeps interview and result recall at or above 0.95", async () => {
  const result = await runMailEval(SAFE_ENV);
  assert.equal(result.total, 100);
  assert.ok(result.interview.recall >= 0.95, JSON.stringify(result.interview));
  assert.ok(result.result.recall >= 0.95, JSON.stringify(result.result));
  assert.equal(result.passed, true);
  assert.ok(result.ruleOnly.interview < result.interview.recall, "the light model covers rule-ambiguous mail");
});

test("M-156 mail eval refuses a production environment before classifying", async () => {
  await assert.rejects(
    runMailEval({ ...SAFE_ENV, APP_ENV: "production" }),
    /APP_ENV=production/,
  );
  await assert.rejects(
    runMailEval({ ...SAFE_ENV, DATABASE_URL: "postgres://u:p@db.neon.tech/prod" }),
    /database host db\.neon\.tech/,
  );
  await assert.rejects(
    runMailEval({ ...SAFE_ENV, EVAL_USER_ID: "11111111-1111-4111-8111-111111111111" }),
    /not a known test account/,
  );
});