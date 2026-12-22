// O-45: the daily core cron calls push-bot's internal tidy endpoint with the gateway secret.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("the internal memory-tidy route wakes push-bot with the gateway secret", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const seen = { url: "", headers: new Headers(), body: undefined as BodyInit | null | undefined };
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    seen.url = String(input);
    seen.headers = new Headers(init?.headers);
    seen.body = init?.body;
    return new Response(JSON.stringify({ data: { users: 1, results: { ok: 1 } } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const res = await db.call(
    user,
    "POST",
    "/internal/memory-tidy/run",
    undefined,
    { fetch: fakeFetch },
    {
      env: {
        INTERNAL_JOB_TOKEN: "job-secret",
        MEMORY_TIDY_ENABLED: "true",
        AI_ORIGIN: "https://ai.test/",
        AI_SHARED_SECRET: "gateway-secret",
      },
      headers: { authorization: "Bearer job-secret" },
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { users: 1, results: { ok: 1 } });
  assert.equal(seen.url, "https://ai.test/internal/memory/tidy");
  assert.equal(seen.headers?.get("x-push-ai-secret"), "gateway-secret");
  assert.equal(seen.headers?.get("x-push-internal"), "1");
  assert.equal(seen.body, "{}");
});

test("the internal memory-tidy route refuses a wrong job token", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const res = await db.call(
    user,
    "POST",
    "/internal/memory-tidy/run",
    undefined,
    { fetch: async () => new Response("{}", { status: 200 }) },
    { env: { INTERNAL_JOB_TOKEN: "job-secret", AI_ORIGIN: "https://ai.test" } },
  );
  assert.equal(res.status, 401);
});

test("the nightly memory tidy sends nothing while it is switched off", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  let calls = 0;
  const res = await db.call(
    user,
    "POST",
    "/internal/memory-tidy/run",
    undefined,
    { fetch: async () => { calls += 1; return new Response("{}", { status: 200 }); } },
    {
      env: { INTERNAL_JOB_TOKEN: "job-secret", AI_ORIGIN: "https://ai.test" },
      headers: { authorization: "Bearer job-secret" },
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { status: "off", users: 0 });
  assert.equal(calls, 0);
});
