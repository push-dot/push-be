import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { configProblems } from "./check-config.mjs";

const script = path.join(import.meta.dirname, "check-config.mjs");

const valid = {
  AI_SHARED_SECRET: "a".repeat(16),
  INTERNAL_API_SECRET: "b".repeat(16),
  CODE_HMAC_SECRET: "c".repeat(16),
  INTERNAL_JOB_TOKEN: "d".repeat(16),
  DISPATCH_SECRET: "e".repeat(16),
  ADMIN_TOKEN: "f".repeat(16),
  CORE_ORIGIN: "https://core.example",
};

void test("valid secrets and core origin have no problems", () => {
  assert.deepStrictEqual(configProblems(valid), []);
});

void test("a short secret names the variable, never the value", () => {
  const problems = configProblems({ INTERNAL_JOB_TOKEN: "short" });
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /INTERNAL_JOB_TOKEN/);
  assert.doesNotMatch(problems[0], /short/);
});

void test("a non-https or unparseable core origin is a problem", () => {
  for (const origin of ["http://core.example", "not a url"]) {
    const problems = configProblems({ CORE_ORIGIN: origin });
    assert.strictEqual(problems.length, 1);
    assert.match(problems[0], /CORE_ORIGIN/);
  }
});

void test("unset values are not problems", () => {
  assert.deepStrictEqual(configProblems({}), []);
});

const run = (env) =>
  spawnSync(process.execPath, [script], { env, encoding: "utf8" });

void test("staging fails with an error annotation", () => {
  const result = run({
    STAGE: "staging",
    INTERNAL_JOB_TOKEN: "short",
    PATH: process.env.PATH,
  });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /::error/);
});

void test("production warns and passes without printing the value", () => {
  const result = run({
    STAGE: "production",
    INTERNAL_JOB_TOKEN: "short",
    PATH: process.env.PATH,
  });
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /::warning/);
  assert.doesNotMatch(result.stdout, /short/);
});