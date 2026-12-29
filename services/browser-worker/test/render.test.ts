import assert from "node:assert/strict";
import { test } from "node:test";

import { BrowserBudget, LEASE_MS, MONTH_LIMIT_MS } from "../src/budget.ts";
import type { BudgetStorage } from "../src/budget.ts";
import { handleRender, mayLoad, publicUrl, readerPage } from "../src/render.ts";
import type { Renderer } from "../src/render.ts";
import type { BrowserEnv } from "../src/types.ts";

const START = Date.UTC(2026, 11, 22);

const budgetAt = (clock: { now: number }) => {
  const kept = new Map<string, Awaited<ReturnType<BudgetStorage["get"]>>>();
  const storage: BudgetStorage = {
    get: async (key) => structuredClone(kept.get(key)),
    put: async (key, value) => {kept.set(key, structuredClone(value));},
  };
  return new BrowserBudget({ storage }, undefined, () => clock.now);
};

const envWith = (budget: BrowserBudget): BrowserEnv => ({
  BROWSER: { fetch: () => Promise.reject(new Error("no browser in tests")) },
  BROWSER_BUDGET: { getByName: () => ({ fetch: (request) => budget.fetch(request) }) },
});

const used = async (budget: BrowserBudget): Promise<number> => {
  const body: { usedMs: number } = await (await budget.fetch(new Request("https://budget.internal/status"))).json();
  return body.usedMs;
};

test("only public web pages are read, and the page cannot move to another host", () => {
  for (const bad of ["", "ftp://a.com", "https://u:p@a.com", "http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/", "https://x.internal"]) {
    assert.equal(publicUrl(bad), null, bad);
  }
  assert.ok(publicUrl("https://example.com/a?b=1"));
  assert.equal(mayLoad("https://example.com/next", true, "example.com"), true);
  assert.equal(mayLoad("https://other.com/", true, "example.com"), false);
  assert.equal(mayLoad("https://cdn.com/app.js", false, "example.com"), true);
  assert.equal(mayLoad("http://10.0.0.1/", false, "example.com"), false);
  assert.equal(mayLoad("data:text/html,x", true, "example.com"), false);
});

test("two browsers at once, and the time used is charged", async () => {
  const clock = { now: START };
  const budget = budgetAt(clock);
  const first = await budget.acquire();
  assert.ok("lease" in first);
  assert.ok("lease" in await budget.acquire());
  assert.deepEqual(await budget.acquire(), { code: "BROWSER_BUSY" });
  await budget.release(first.lease, 5000);
  assert.equal(await used(budget), 5000);
  await budget.release(first.lease, 5000);
  assert.equal(await used(budget), 5000);
  clock.now += LEASE_MS;
  assert.equal(await used(budget), 5000 + LEASE_MS);
});

test("the month stops before 8 hours and starts again next month", async () => {
  const clock = { now: START };
  const budget = budgetAt(clock);
  let runs = 0;
  for (;;) {
    const got = await budget.acquire();
    if (!("lease" in got)) {
      assert.equal(got.code, "BROWSER_MONTH_LIMIT");
      break;
    }
    runs += 1;
    await budget.release(got.lease, LEASE_MS);
  }
  assert.equal(runs, Math.floor(MONTH_LIMIT_MS / LEASE_MS));
  assert.ok(await used(budget) <= MONTH_LIMIT_MS);
  clock.now = Date.UTC(2027, 0, 1);
  assert.ok("lease" in await budget.acquire());
});

const USER = "11111111-1111-4111-8111-111111111111";
const JOB = "33333333-3333-4333-8333-333333333333";
const PAGE = JSON.stringify({ url: "https://example.com/", jobId: JOB });

test("a render gives its lease back, also when it fails", async () => {
  const clock = { now: START };
  const budget = budgetAt(clock);
  const now = () => clock.now;
  const caller = { userId: USER, charge: () => Promise.resolve() };
  const ok = await handleRender(PAGE, envWith(budget), caller, async (_binding, url) => {
    clock.now += 3000;
    return { url, text: "hello" };
  }, now);
  assert.deepEqual(await ok.json(), { url: "https://example.com/", text: "hello" });
  const failed = await handleRender(PAGE, envWith(budget), caller, async () => {
    clock.now += 1000;
    throw new Error("boom");
  }, now);
  assert.equal(failed.status, 502);
  assert.equal(await used(budget), 4000);
  assert.equal((await handleRender('{"url":"http://localhost/"}', envWith(budget), caller)).status, 400);
  assert.equal((await handleRender("nope", envWith(budget), caller)).status, 400);
});

test("a render charges the time from open to close once: also a page that timed out, not a browser that never opened or died", async () => {
  const clock = { now: START };
  const env = envWith(budgetAt(clock));
  const charged: Array<{ id: string; ms: number; jobId: string | null }> = [];
  let failures = 0;
  const charge = async (input: { id: string; ms: number; jobId: string | null }): Promise<void> => {
    charged.push(input);
    if (failures > 0) {
      failures -= 1;
      throw new Error("core is busy");
    }
  };
  const read = (renderer: Renderer, userId = USER) => handleRender(PAGE, env, { userId, charge }, renderer, () => clock.now);
  const page: Renderer = async (_binding, url, meter) => {
    clock.now += 2000;
    meter.opened();
    clock.now += 3100;
    return { url, text: "hello" };
  };

  await read(page);
  assert.deepEqual(charged.map(({ ms, jobId }) => [ms, jobId]), [[3100, JOB]]);

  failures = 2;
  await read(page);
  assert.deepEqual([charged.length, new Set(charged.slice(1).map((one) => one.id)).size], [4, 1]);

  const timedOut = await read(async (_binding, _url, meter) => {
    meter.opened();
    clock.now += 40_000;
    throw new Error("render took too long");
  });
  assert.deepEqual([timedOut.status, charged.at(-1)?.ms, charged.length], [502, 40_000, 5]);

  await read(async () => { throw new Error("no browser"); });
  await read(async (_binding, _url, meter) => {
    meter.opened();
    meter.lost();
    throw new Error("the browser died");
  });
  await read(page, "00000000-0000-4000-8000-0000000b7075");
  assert.equal(charged.length, 5);
});

test("the page reader goes by the name the AI service reads with", async () => {
  const asked: Array<object> = [];
  await readerPage({ newPage: async (options) => {asked.push(options);} }, "ko-KR");
  assert.deepEqual(asked, [{ locale: "ko-KR", userAgent: "PushBot/1.0 (+https://push.devcyjoon.tech/bot)" }]);
});

test("en-US is passed on, and any other locale value stays ko-KR", async () => {
  const seen: Array<string> = [];
  const renderer: Renderer = async (_binding, url, _meter, locale) => {
    seen.push(locale);
    return { url, text: "hi" };
  };
  const caller = { userId: USER, charge: () => Promise.resolve() };
  const read = (body: string) => handleRender(body, envWith(budgetAt({ now: START })), caller, renderer);
  await read(JSON.stringify({ url: "https://example.com/", locale: "en-US" }));
  await read(JSON.stringify({ url: "https://example.com/", locale: "en" }));
  await read(JSON.stringify({ url: "https://example.com/", locale: "ko-KR" }));
  await read(JSON.stringify({ url: "https://example.com/" }));
  assert.deepEqual(seen, ["en-US", "ko-KR", "ko-KR", "ko-KR"]);
});
