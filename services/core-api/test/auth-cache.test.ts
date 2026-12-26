import assert from "node:assert/strict";
import { test } from "node:test";

import { AUTH_CACHE_TTL_MS, AuthCache, hasStepBefore } from "../src/auth-cache.ts";
import { ctxFor } from "../test-support/recorder.ts";
import type { Row } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { resolveUser } from "../src/routes/auth-session.ts";

const NOW = Date.parse("2026-11-26T00:00:00Z");
const EXPIRES = new Date(NOW + 900_000).toISOString();

const userRow = (id: string) => ({
  id, display_name: "n", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null,
  period_ends_at: null, created_at: "2026-01-01T00:00:00Z", is_employer: false, email: "", provider: "",
  company_id: null, company_role: null, token_expires_at: EXPIRES,
});

const ctxOf = (method: string, cache: AuthCache | undefined, nowMs: number, counter: { n: number }, id = "u1") => {
  const query: Deps["query"] = async () => {
    counter.n += 1;
    return { rows: [userRow(id)], rowCount: 1 };
  };
  return { ...ctxFor({ query, authCache: cache }, {}, new Date(nowMs)), request: new Request("https://core.test/api/v1/me", { method }) };
};

test("GET reuses the user inside the TTL and reloads after it", async () => {
  const cache = new AuthCache();
  const counter = { n: 0 };
  await resolveUser(ctxOf("GET", cache, NOW, counter), "tok");
  await resolveUser(ctxOf("GET", cache, NOW + AUTH_CACHE_TTL_MS - 1, counter), "tok");
  assert.equal(counter.n, 1);
  await resolveUser(ctxOf("GET", cache, NOW + AUTH_CACHE_TTL_MS, counter), "tok");
  assert.equal(counter.n, 2);
});

test("a write always reads fresh and drops the caller's cached tokens", async () => {
  const cache = new AuthCache();
  const counter = { n: 0 };
  await resolveUser(ctxOf("GET", cache, NOW, counter), "tok");
  await resolveUser(ctxOf("POST", cache, NOW, counter), "tok");
  assert.equal(counter.n, 2);
  assert.equal(cache.size, 0);
  await resolveUser(ctxOf("GET", cache, NOW, counter), "tok");
  assert.equal(counter.n, 3);
});

const STEPS = [
  ["agreed to no terms", { consented_terms_version: null }, { consented_terms_version: "1.3" }],
  ["agreed to terms that no longer count", { consented_terms_version: "1.0" }, { consented_terms_version: "1.3" }],
  ["an employer without a company", { is_employer: true }, { is_employer: true, company_id: "c1" }],
] as const;

for (const [name, waiting, done] of STEPS) {
  test(`a user who is ${name} is read again until the step is taken`, async () => {
    const cache = new AuthCache();
    let state: Row = waiting;
    let reads = 0;
    const query: Deps["query"] = async () => {
      reads += 1;
      return { rows: [{ ...userRow("u1"), ...state }], rowCount: 1 };
    };
    const read = () => resolveUser({ ...ctxFor({ query, authCache: cache }, {}, new Date(NOW)), request: new Request("https://core.test/api/v1/me") }, "tok");
    await read();
    await read();
    assert.equal(reads, 2);
    state = done;
    const user = await read();
    assert.equal(hasStepBefore(user, {}, new Date(NOW)), false);
    await read();
    assert.equal(reads, 3, "kept from then on");
  });
}

test("an entry never outlives its token", () => {
  const cache = new AuthCache();
  const { user } = ctxFor({ query: async () => ({ rows: [], rowCount: 0 }) });
  cache.put("h", user, NOW, NOW + 1000);
  assert.equal(cache.get("h", NOW + 999)?.id, user.id);
  assert.equal(cache.get("h", NOW + 1000), undefined);
  cache.put("gone", user, NOW, NOW);
  assert.equal(cache.size, 0);
});

test("dropping a person keeps the entries of the others", () => {
  const cache = new AuthCache();
  const { user } = ctxFor({ query: async () => ({ rows: [], rowCount: 0 }) });
  cache.put("mine", user, NOW, NOW + 1000);
  cache.put("theirs", { ...user, id: "another" }, NOW, NOW + 1000);
  cache.dropUser(user.id);
  assert.equal(cache.get("mine", NOW), undefined);
  assert.equal(cache.get("theirs", NOW)?.id, "another");
});

test("without a cache every request queries", async () => {
  const counter = { n: 0 };
  await resolveUser(ctxOf("GET", undefined, NOW, counter), "tok");
  await resolveUser(ctxOf("GET", undefined, NOW, counter), "tok");
  assert.equal(counter.n, 2);
});
