// The test server's own way in (staging-front): the caller's address is believed only with the key.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from '../src/handler.ts';
import type { Deps, FrontEnv } from '../src/handler.ts';
import { fromEntrance } from "../src/http.ts";

const FRONT = "198.51.100.9";

const world = (extra: Partial<FrontEnv> = { ENTRANCE_KEY: "k" }) => {
  resetLimits();
  const seen: Array<{ headers: Headers; body: string }> = [];
  const buckets: Array<string> = [];
  const binding = {
    fetch: async (request: Request) => {
      seen.push({ headers: request.headers, body: await request.text() });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const env: FrontEnv = {
    CORE: binding, APP_ENV: "production", AI_ORIGIN: "https://ai.example.test", AI_SHARED_SECRET: "real", ...extra,
  };
  const deps: Deps = {
    query: async (_sql, params) => {
      buckets.push(JSON.stringify(params));
      return [];
    },
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ headers: new Headers(init?.headers), body: await new Response(init?.body).text() });
      return new Response("{}", { status: 202 });
    },
  };
  const post = (path: string, headers: Record<string, string>, body = "{}") => handle(new Request("https://push-be.example" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": FRONT, ...headers },
    body,
  }), env, deps);
  return { env, deps, seen, buckets, post };
};

const CORE = "/api/v1/sources";
const AI = "/api/v1/ai/generate";
const through = (key: string) => ({ "x-push-entrance-key": key, "x-forwarded-for": "203.0.113.7, 10.0.0.2" });

test("with the right key core, the AI service and the limit per address get the caller's address", async () => {
  const { env, deps, seen, buckets, post } = world();
  await post(CORE, through("k"));
  await post(AI, through("k"));
  for (const request of seen) {
    assert.equal(request.headers.get("cf-connecting-ip"), "203.0.113.7");
    assert.equal(request.headers.get("x-push-entrance-key"), null);
  }
  assert.equal(seen.length, 2);

  // The public limit keys on the address: two callers through one front count apart, one caller counts once.
  const health = (caller: string) => handle(new Request("https://push-be.example/api/v1/healthz", {
    headers: { "cf-connecting-ip": FRONT, "x-push-entrance-key": "k", "x-forwarded-for": caller },
  }), env, deps);
  const bucketOf = async (caller: string) => {
    resetLimits();
    buckets.length = 0;
    await health(caller);
    // Without the minute behind the address: it can change between two calls.
    return buckets[0]?.match(/ip:[^":]*/)?.[0];
  };
  const [first, again, other] = [await bucketOf("203.0.113.7"), await bucketOf("203.0.113.7"), await bucketOf("203.0.113.8")];
  assert.ok(first);
  assert.equal(again, first);
  assert.notEqual(other, first);
});

test("with a wrong key or none configured the address stays Cloudflare's and the key goes no further", async () => {
  for (const [extra, key] of [[{ ENTRANCE_KEY: "k" }, "wrong"], [{}, "k"], [{ ENTRANCE_KEY: "" }, ""]] as const) {
    const { seen, post } = world(extra);
    await post(CORE, through(key));
    await post(AI, through(key));
    assert.equal(seen.length, 2);
    for (const request of seen) {
      assert.equal(request.headers.get("cf-connecting-ip"), FRONT);
      assert.equal(request.headers.get("x-push-entrance-key"), null);
    }
  }
});

test("without the key header the request is the same one, whatever x-forwarded-for says", async () => {
  const { env, seen, post } = world();
  const plain = new Request("https://push-be.example" + CORE, { headers: { "x-forwarded-for": "203.0.113.7" } });
  assert.equal(await fromEntrance(plain, env), plain);
  await post(CORE, { "x-forwarded-for": "203.0.113.7" });
  await post(AI, { "x-forwarded-for": "203.0.113.7" });
  for (const request of seen) {assert.equal(request.headers.get("cf-connecting-ip"), FRONT);}
});

test("a body through the entrance arrives whole, and the abort signal stays connected", async () => {
  const { env, seen, post } = world();
  const body = JSON.stringify({ text: "가".repeat(200_000) });
  await post(CORE, through("k"), body);
  await post(AI, through("k"), body);
  assert.deepEqual(seen.map((request) => request.body === body), [true, true]);

  const abort = new AbortController();
  const streamed: RequestInit & { duplex: "half" } = {
    method: "POST", headers: through("k"), signal: abort.signal, duplex: "half",
    body: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("part")); c.close(); } }),
  };
  const request = await fromEntrance(new Request("https://push-be.example" + AI, streamed), env);
  assert.equal(await request.text(), "part");
  abort.abort();
  assert.equal(request.signal.aborted, true);
});
