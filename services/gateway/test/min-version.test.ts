import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";
import { parseVersion } from "../src/routes/min-version.ts";

const NOW = new Date("2026-10-18T00:00:00Z");

function assertBody<T>(_value: unknown): asserts _value is T { /* the test's own assertions check the shape it reads */ }

const readJson = async <T>(res: Response): Promise<T> => {
  const body: unknown = await res.json();
  assertBody<T>(body);
  return body;
};

function env(min?: string): FrontEnv {
  return {
    DATABASE_URL: "postgres://example",
    CORE: { async fetch() { throw new Error("core should not be called"); } },
    APP_ENV: "production",
    MANAGED_AI: "1",
    SSE_MAX_POLLS: "3",
    MODEL_CACHE_TTL: "600",
    JOB_SITES_CACHE_TTL: "3600",
    BOT_MIN_APP_VERSION: min,
  };
}

function deps(): Deps {
  return {
    query: async () => [],
    sleep: async () => {},
    now: () => NOW,
  };
}

const send = (path: string, headers: Record<string, string>, min?: string): Promise<Response> => {
  resetLimits();
  return handle(new Request(`https://push-be.example${path}`, { headers }), env(min), deps());
};

const BOT = { "x-client-app": "push-bot" };

test("parseVersion pads missing parts and rejects anything else", () => {
  assert.deepEqual(parseVersion("1.4.0"), [1, 4, 0]);
  assert.deepEqual(parseVersion("1.4"), [1, 4, 0]);
  assert.deepEqual(parseVersion("2"), [2, 0, 0]);
  assert.equal(parseVersion("abc"), null);
  assert.equal(parseVersion(""), null);
  assert.equal(parseVersion("1.2.3.4"), null);
  assert.equal(parseVersion("1..2"), null);
});

test("a push-bot below BOT_MIN_APP_VERSION gets 426 with the minimum", async () => {
  const res = await send("/api/v1/conversations", { ...BOT, "x-client-version": "1.9.9" }, "2.0.0");
  assert.equal(res.status, 426);
  const body = await readJson<{ error: { code: string; details: { minVersion: string } } }>(res);
  assert.equal(body.error.code, "UPGRADE_REQUIRED");
  assert.equal(body.error.details.minVersion, "2.0.0");
  assert.equal(res.headers.get("x-min-app-version"), "2.0.0");
});

test("an equal, higher, or numerically higher version passes", async () => {
  assert.notEqual((await send("/api/v1/conversations", { ...BOT, "x-client-version": "2.0.0" }, "2.0.0")).status, 426);
  assert.notEqual((await send("/api/v1/conversations", { ...BOT, "x-client-version": "2.0.1" }, "2.0.0")).status, 426);
  assert.notEqual((await send("/api/v1/conversations", { ...BOT, "x-client-version": "10.0.0" }, "9.0.0")).status, 426);
});

test("a missing version header passes", async () => {
  assert.notEqual((await send("/api/v1/conversations", BOT, "2.0.0")).status, 426);
});

test("a request without X-Client-App is not gated", async () => {
  assert.notEqual((await send("/api/v1/conversations", { "x-client-version": "1.0.0" }, "2.0.0")).status, 426);
});

test("an empty or unparseable minimum leaves the gate off", async () => {
  assert.notEqual((await send("/api/v1/conversations", { ...BOT, "x-client-version": "1.0.0" }, "")).status, 426);
  assert.notEqual((await send("/api/v1/conversations", { ...BOT, "x-client-version": "1.0.0" }, "abc")).status, 426);
});

test("a path outside /api/v1/ is not gated", async () => {
  assert.notEqual((await send("/healthz", { ...BOT, "x-client-version": "1.0.0" }, "2.0.0")).status, 426);
  assert.notEqual((await send("/api/v1", { ...BOT, "x-client-version": "1.0.0" }, "2.0.0")).status, 426);
});