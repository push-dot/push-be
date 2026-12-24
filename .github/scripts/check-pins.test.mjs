import { test } from "node:test";
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const script = path.join(repoRoot, ".github/scripts/check-pins.mjs");

const run = (...args) =>
  spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, encoding: "utf8" });

void test("every pin is recorded and unexpired", () => {
  const result = run();
  assert.strictEqual(result.status, 0);
  assert.match(result.stdout, /pins ok: 7/);
});

void test("an expired pin fails the check", () => {
  const result = run("--today", "2099-01-01");
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /expired opentelemetry-sdk/);
});