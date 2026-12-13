import assert from "node:assert/strict";
import { test } from "node:test";

import worker from "../src/index.ts";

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
