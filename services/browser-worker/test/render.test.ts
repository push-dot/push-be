import assert from "node:assert/strict";
import { test } from "node:test";

import { BrowserBudget, LEASE_MS, MONTH_LIMIT_MS } from "../src/budget.ts";
import type { BudgetStorage } from "../src/budget.ts";
import { handleRender, mayLoad, publicUrl } from "../src/render.ts";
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

test("a render gives its lease back, also when it fails", async () => {
  const clock = { now: START };
  const budget = budgetAt(clock);
  const now = () => clock.now;
  const ok = await handleRender('{"url":"https://example.com/"}', envWith(budget), async (_binding, url) => {
    clock.now += 3000;
    return { url, text: "hello" };
  }, now);
  assert.deepEqual(await ok.json(), { url: "https://example.com/", text: "hello" });
  const failed = await handleRender('{"url":"https://example.com/"}', envWith(budget), async () => {
    clock.now += 1000;
    throw new Error("boom");
  }, now);
  assert.equal(failed.status, 502);
  assert.equal(await used(budget), 4000);
  assert.equal((await handleRender('{"url":"http://localhost/"}', envWith(budget))).status, 400);
  assert.equal((await handleRender("nope", envWith(budget))).status, 400);
});
