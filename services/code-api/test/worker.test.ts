import assert from "node:assert/strict";
import { test } from "node:test";

import worker, { handleWorker } from "../src/index.ts";
import type { Sql } from "../src/postgres.ts";
import { SECRET, signedRequest } from "./sign.ts";

test("health does not need the session binding", async () => {
  const res = await worker.fetch(new Request("https://code-api.internal/healthz"), {});
  assert.equal(res.status, 200);
});

test("production without the session binding fails closed", async () => {
  const res = await worker.fetch(new Request("https://code-api.internal/api/v1/code/sessions"), {
    DATABASE_URL: "postgres://example",
    APP_ENV: "production",
    CODE_RUNNER: "mock",
    CODE_HMAC_SECRET: "secret",
  });
  assert.equal(res.status, 500);
  const body: { error: { code: string } } = await res.json();
  assert.equal(body.error.code, "NOT_CONFIGURED");
});

test("the worker re-reads users.plan and returns PLAN_REQUIRED when it is no longer PRO", async () => {
  const queries: Array<string> = [];
  const sql: Sql = {
    query: (text) => {
      queries.push(text);
      return Promise.resolve([{ plan: "BASIC" }]);
    },
  };
  const res = await handleWorker(
    await signedRequest("GET", "/api/v1/code/plugins", "", { at: new Date() }),
    {
      DATABASE_URL: "postgres://example",
      APP_ENV: "development",
      CODE_RUNNER: "mock",
      CODE_HMAC_SECRET: SECRET,
    },
    undefined,
    sql,
  );
  assert.equal(res.status, 403);
  const body: { error: { code: string; details: { requiredPlan: string } } } = await res.json();
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "PRO");
  assert.ok(queries.some((query) => query.includes("FROM users")));
});
