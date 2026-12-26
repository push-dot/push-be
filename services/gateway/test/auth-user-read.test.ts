// Each request reads its user from the database, exactly once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { FrontEnv, Query } from "../src/handler.ts";
import { complete } from "./fakes.ts";

const NOW = new Date("2026-10-18T00:00:00Z");
const BOT = "99999999-1234-5678-1234-567812345678";

/** One instance with a signed-in FREE employer without a company that it has already read once. */
const signedIn = async () => {
  resetLimits();
  const forwarded: Array<string> = [];
  const env: FrontEnv = {
    DATABASE_URL: "postgres://example", APP_ENV: "production", CODE_HMAC_SECRET: "test-secret",
    CORE: { async fetch() { throw new Error("core should not be called"); } },
    CODE: { async fetch(request: Request) { forwarded.push(new URL(request.url).pathname); return new Response("{}", { status: 200 }); } },
  };
  const state = { plan: "FREE", company: "", reads: 0 };
  const query: Query = async (sql) => {
    if (sql.includes("access_tokens")) {
      state.reads += 1;
      return [{ id: "12345678-1234-5678-1234-567812345678", display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
        expires_at: "2099-01-01T00:00:00Z", plan: state.plan, is_employer: true, company_id: state.company, hits: 8, granted: 8 }];
    }
    if (sql.includes("FROM bot_access")) {return [{ "?column?": 1 }];}
    return sql.includes("bot_id") ? [{ bot_id: BOT, job_id: null }] : [];
  };
  const send = (path: string, headers: Record<string, string> = {}): Promise<Response> => handle(
    new Request("https://push-be.example" + path, { headers: { authorization: "Bearer token", ...headers } }),
    env, { query: complete(query), sleep: async () => {}, now: () => NOW });
  const me = async (): Promise<{ plan: string; companyId: string | null }> => {
    const body: { data: { plan: string; companyId: string | null } } = JSON.parse(await (await send("/api/v1/auth/me")).text());
    return body.data;
  };
  assert.equal((await me()).plan, "FREE");
  state.reads = 0;
  return { state, forwarded, send, me };
};

test("a joined company and a bought plan show in the next answer, read once", async () => {
  const { state, me } = await signedIn();
  state.plan = "PRO";
  state.company = "c1";
  const seen = await me();
  assert.deepEqual([seen.plan, seen.companyId, state.reads], ["PRO", "c1", 1]);
});

test("a code request right after the purchase is served, and a FREE one refused, each with one read", async () => {
  const { state, forwarded, send } = await signedIn();
  assert.equal((await send("/api/v1/code/sessions")).status, 403);
  assert.equal(state.reads, 1);
  state.plan = "PRO";
  assert.equal((await send("/api/v1/code/sessions")).status, 200);
  assert.equal(state.reads, 2);
  assert.equal(forwarded.length, 1);
});

test("the push-bot gate and the stream route share the one read, and the next request reads again", async () => {
  const { state, send } = await signedIn();
  const stream = () => send(`/api/v1/bots/${BOT}/stream`, { "x-client-app": "push-bot" });
  assert.equal((await stream()).status, 204);
  assert.equal(state.reads, 1);
  assert.equal((await stream()).status, 204);
  assert.equal(state.reads, 2);
});
