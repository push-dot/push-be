// What a kept user never answers for: which plan the person has, and a refusal because of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { FrontEnv, Query } from "../src/handler.ts";
import { complete } from "./fakes.ts";

const NOW = new Date("2026-10-18T00:00:00Z");

/** One instance with a signed-in FREE user it has already read, and the count of user reads from then on. */
const signedIn = async () => {
  resetLimits();
  const forwarded: Array<string> = [];
  const env: FrontEnv = {
    DATABASE_URL: "postgres://example", APP_ENV: "production", CODE_HMAC_SECRET: "test-secret",
    CORE: { async fetch() { throw new Error("core should not be called"); } },
    CODE: { async fetch(request: Request) { forwarded.push(new URL(request.url).pathname); return new Response("{}", { status: 200 }); } },
  };
  const state = { plan: "FREE", reads: 0 };
  const query: Query = async (sql) => {
    if (!sql.includes("access_tokens")) {return [];}
    state.reads += 1;
    return [{ id: "12345678-1234-5678-1234-567812345678", display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
      expires_at: "2099-01-01T00:00:00Z", plan: state.plan, hits: 8, granted: 8 }];
  };
  const get = (path: string): Promise<Response> => handle(new Request("https://push-be.example" + path, { headers: { authorization: "Bearer token" } }),
    env, { query: complete(query), sleep: async () => {}, now: () => NOW });
  const me = async (): Promise<string> => {
    const body: { data: { plan: string } } = JSON.parse(await (await get("/api/v1/auth/me")).text());
    return body.data.plan;
  };
  assert.equal(await me(), "FREE");
  state.reads = 0;
  return { state, forwarded, me, code: () => get("/api/v1/code/sessions") };
};

test("auth/me reads the user again, so a purchase shows at once", async () => {
  const { state, me } = await signedIn();
  state.plan = "PRO";
  assert.equal(await me(), "PRO");
  assert.equal(state.reads, 1);
});

test("a code request right after the purchase is served, and then from the kept user", async () => {
  const { state, forwarded, code } = await signedIn();
  state.plan = "PRO";
  assert.equal((await code()).status, 200);
  assert.equal(state.reads, 1);
  assert.equal((await code()).status, 200);
  assert.equal(state.reads, 1);
  assert.equal(forwarded.length, 2);
});

test("a FREE user is still refused, after exactly one more read", async () => {
  const { state, forwarded, code } = await signedIn();
  assert.equal((await code()).status, 403);
  assert.equal(state.reads, 1);
  assert.deepEqual(forwarded, []);
});
