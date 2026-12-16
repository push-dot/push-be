import assert from "node:assert/strict";
import { test } from "node:test";

import { egressOf } from "../src/durable.ts";
import { forwardToOpenRouter } from "../src/egress.ts";

const KEY = "sk-or-v1-testkey";

function capture() {
  const seen: Array<Request> = [];
  const fetchImpl = async (request: Request): Promise<Response> => { seen.push(request); return new Response("upstream", { status: 201 }); };
  return { seen, fetchImpl };
}

test("a host other than openrouter.ai is refused and nothing is sent", async () => {
  const { seen, fetchImpl } = capture();
  for (const url of ["https://evil.example/v1", "https://openrouter.ai.evil.example/v1", "http://openrouter.ai/v1", "https://api.openrouter.ai/v1"]) {
    const res = await forwardToOpenRouter(new Request(url), KEY, fetchImpl);
    assert.equal(res.status, 403);
  }
  assert.equal(seen.length, 0);
});

test("an empty key answers 503 RUN_KEY_UNAVAILABLE", async () => {
  const { seen, fetchImpl } = capture();
  const res = await forwardToOpenRouter(new Request("https://openrouter.ai/api/v1/chat/completions"), "", fetchImpl);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: "RUN_KEY_UNAVAILABLE" } });
  assert.equal(seen.length, 0);
});

test("Authorization is replaced, the rest of the request is unchanged", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions?x=1", {
    method: "POST",
    headers: { authorization: "Bearer push-proxied", "content-type": "application/json", "x-title": "push" },
    body: '{"stream":true}',
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 201);
  const sent = seen[0];
  assert.equal(sent?.url, "https://openrouter.ai/api/v1/chat/completions?x=1");
  assert.equal(sent?.method, "POST");
  assert.equal(sent?.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(sent?.headers.get("content-type"), "application/json");
  assert.equal(sent?.headers.get("x-title"), "push");
  assert.equal(await sent?.text(), '{"stream":true}');
});

test("the upstream response is returned as is, a stream stays a stream", async () => {
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("data: 1\n\n")); } });
  const upstream = new Response(body, { headers: { "content-type": "text/event-stream" } });
  const res = await forwardToOpenRouter(new Request("https://openrouter.ai/api/v1/chat/completions"), KEY, async () => upstream);
  assert.equal(res, upstream);
  assert.equal(res.body, body);
});

test("egressOf: only CODE_KEY_PROXY=1 builds a factory, with the key in props", () => {
  const calls: Array<string> = [];
  const state = { waitUntil: () => undefined, exports: { OpenRouterEgress: (options: { props: { key: string } }) => { calls.push(options.props.key); return { fetch: async () => new Response() }; } } };
  assert.equal(egressOf(state, {}), undefined);
  assert.equal(egressOf(state, { CODE_KEY_PROXY: "0" }), undefined);
  egressOf(state, { CODE_KEY_PROXY: "1" })?.(KEY);
  assert.deepEqual(calls, [KEY]);
  assert.throws(() => egressOf({ waitUntil: () => undefined }, { CODE_KEY_PROXY: "1" }));
});
