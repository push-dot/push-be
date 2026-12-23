import assert from "node:assert/strict";
import { test } from "node:test";

import { withNeonRetry } from "../src/db-retry.ts";
import type { Query } from "../src/handler.ts";
import type { Row } from "../src/types.ts";

const noSleep = { sleep: async () => {} };

const scripted = (steps: Array<() => Promise<Array<Row>>>) => {
  let calls = 0;
  const query: Query = async () => {
    const step = steps[Math.min(calls, steps.length - 1)];
    calls += 1;
    return step();
  };
  return { query, calls: () => calls };
};

const abortError = (message: string) => Object.assign(new Error(message), { code: "57P01" });

test("SELECT that hits 57P01 once is retried and returns the result", async () => {
  const { query, calls } = scripted([
    () => { throw abortError("server shutting down"); },
    async () => [{ ok: 1 }],
  ]);
  const result = await withNeonRetry(query, noSleep)("SELECT 1", []);
  assert.deepEqual(result, [{ ok: 1 }]);
  assert.equal(calls(), 2);
});

test("INSERT that hits 57P01 once is retried because the server aborted it", async () => {
  const { query, calls } = scripted([
    () => { throw abortError("server shutting down"); },
    async () => [],
  ]);
  await withNeonRetry(query, noSleep)("INSERT INTO t VALUES (1)", []);
  assert.equal(calls(), 2);
});

test("INSERT with a lost connection is not retried and throws the same error", async () => {
  const error = new Error("Connection terminated unexpectedly");
  const { query, calls } = scripted([
    () => { throw error; },
    async () => [],
  ]);
  await assert.rejects(
    withNeonRetry(query, noSleep)("INSERT INTO t VALUES (1)", []),
    (thrown: unknown) => thrown === error,
  );
  assert.equal(calls(), 1);
});

test("SELECT with a lost connection is retried until it succeeds", async () => {
  const { query, calls } = scripted([
    () => { throw new Error("Connection terminated"); },
    () => { throw new Error("Connection terminated"); },
    async () => [{ ok: 1 }],
  ]);
  const result = await withNeonRetry(query, noSleep)("SELECT 1", []);
  assert.deepEqual(result, [{ ok: 1 }]);
  assert.equal(calls(), 3);
});

test("SELECT that keeps hitting 57P01 throws the last error after 3 attempts", async () => {
  const errors = [abortError("first"), abortError("second"), abortError("third")];
  const { query, calls } = scripted(errors.map((error) => () => { throw error; }));
  await assert.rejects(
    withNeonRetry(query, noSleep)("SELECT 1", []),
    (thrown: unknown) => thrown === errors[2],
  );
  assert.equal(calls(), 3);
});

test("an unrelated error is thrown at once", async () => {
  const { query, calls } = scripted([
    () => { throw new Error("syntax error"); },
    async () => [],
  ]);
  await assert.rejects(withNeonRetry(query, noSleep)("SELECT 1", []), /syntax error/);
  assert.equal(calls(), 1);
});

test("the retry warning carries no SQL text", async (t) => {
  const warnings: Array<string> = [];
  t.mock.method(console, "warn", (...args: Array<unknown>) => {
    warnings.push(args.map(String).join(" "));
  });
  const sql = "SELECT secret_column FROM users WHERE token = 'abc123'";
  const { query } = scripted([
    () => { throw abortError("server shutting down"); },
    async () => [],
  ]);
  await withNeonRetry(query, noSleep)(sql, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes("secret_column"), false);
  assert.equal(warnings[0].includes("abc123"), false);
  assert.equal(warnings[0].includes("server shutting down"), false);
  assert.match(warnings[0], /^\{"dbRetry":1,"error":"Error 57P01 at /);
});