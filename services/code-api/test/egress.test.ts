import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { OPENROUTER_MODEL } from "../src/agent-config.ts";
import { CodeSession, egressOf } from "../src/durable.ts";
import { ANSWER_PATH, forwardToOpenRouter } from "../src/egress.ts";
import { isJsonObject } from "../src/http.ts";
import { allowedModels } from "../src/models.ts";
import { CODE_PROVIDERS, providerFor } from "../src/providers.ts";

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
  const request = new Request("https://openrouter.ai/api/v1/embeddings?x=1", {
    method: "POST",
    headers: { authorization: "Bearer push-proxied", "content-type": "application/json", "x-title": "push" },
    body: '{"stream":true}',
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 201);
  const sent = seen[0];
  assert.equal(sent?.url, "https://openrouter.ai/api/v1/embeddings?x=1");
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

test("a model call is pinned to approved US providers and the container's provider choice is dropped", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer push-proxied", "content-type": "application/json", "x-title": "push" },
    body: JSON.stringify({
      model: "anthropic/claude-sonnet-5.5",
      models: ["openai/gpt-6-luna"],
      provider: { order: ["other"], allow_fallbacks: true, data_collection: "allow" },
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 201);
  const sent = seen[0];
  assert.ok(sent);
  assert.equal(sent.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(sent.headers.get("content-type"), "application/json");
  assert.equal(sent.headers.get("x-title"), "push");
  const body: unknown = await sent.json();
  assert.ok(isJsonObject(body));
  assert.deepEqual(body.provider, { only: ["anthropic"], allow_fallbacks: false, data_collection: "deny" });
  assert.equal("models" in body, false);
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("deepseek flash is pinned to together and fireworks", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash-1017", messages: [] }),
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 201);
  const sent = seen[0];
  assert.ok(sent);
  const body: unknown = await sent.json();
  assert.ok(isJsonObject(body));
  assert.deepEqual(body.provider, { order: ["together", "fireworks"], only: ["together", "fireworks"], allow_fallbacks: false, data_collection: "deny" });
});

test("a model with no approved provider is refused and nothing is sent", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "meta/llama", messages: [] }),
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: { code: "MODEL_NOT_ALLOWED" } });
  assert.equal(seen.length, 0);
});

test("a model call without a JSON content type is still pinned", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ model: "meta/llama", messages: [] }),
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 400);
  assert.equal(seen.length, 0);
});

test("a model call with bad JSON is refused and nothing is sent", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: { code: "BAD_REQUEST" } });
  assert.equal(seen.length, 0);
});

test("a non-model path passes through unchanged", async () => {
  const { seen, fetchImpl } = capture();
  const request = new Request("https://openrouter.ai/api/v1/models", {
    headers: { authorization: "Bearer push-proxied", "x-title": "push" },
  });
  const res = await forwardToOpenRouter(request, KEY, fetchImpl);
  assert.equal(res.status, 201);
  const sent = seen[0];
  assert.ok(sent);
  assert.equal(sent.method, "GET");
  assert.equal(sent.url, "https://openrouter.ai/api/v1/models");
  assert.equal(sent.headers.get("authorization"), `Bearer ${KEY}`);
  assert.equal(sent.headers.get("x-title"), "push");
  assert.equal(await sent.text(), "");
});

test("every Code tier model and its OpenRouter id has a provider pin", () => {
  const models = allowedModels("ULTRA");
  assert.ok(models.length > 0);
  for (const model of models) {
    const routed = OPENROUTER_MODEL.get(model);
    assert.ok(routed, `${model} has no OpenRouter id`);
    assert.ok(providerFor(model), `${model} has no provider pin`);
    assert.ok(providerFor(routed), `${routed} has no provider pin`);
  }
  assert.deepEqual(providerFor("deepseek/deepseek-v4.1-flash-1017:online"), {
    order: ["together", "fireworks"], only: ["together", "fireworks"], allow_fallbacks: false, data_collection: "deny",
  });
  assert.equal(providerFor("meta/llama"), null);
});

test("egressOf: on unless CODE_KEY_PROXY=0, with the key in props", () => {
  const calls: Array<string> = [];
  const state = { waitUntil: () => undefined, exports: { OpenRouterEgress: (options: { props: { key: string } }) => { calls.push(options.props.key); return { fetch: async () => new Response() }; } } };
  assert.ok(egressOf(state, {}));
  assert.equal(egressOf(state, { APP_ENV: "development", CODE_KEY_PROXY: "0" }), undefined);
  assert.throws(() => egressOf(state, { APP_ENV: "production", CODE_KEY_PROXY: "0" }), /approved US providers/);
  assert.throws(() => egressOf(state, { CODE_KEY_PROXY: "0" }), /approved US providers/);
  egressOf(state, { CODE_KEY_PROXY: "1" })?.(KEY);
  assert.deepEqual(calls, [KEY]);
  assert.throws(() => egressOf({ waitUntil: () => undefined }, {}));
});

test("Code sends only to the companies the policy names (문구와 버전을 먼저 고친다)", () => {
  const named: unknown = JSON.parse(readFileSync(new URL("../../../packages/contracts/ai-providers.json", import.meta.url), "utf8"));
  assert.ok(isJsonObject(named));
  assert.deepEqual([...new Set(CODE_PROVIDERS.flatMap(([, only]) => [...only]))].sort(), named.code);
});

test("docs/ai-providers.json names the providers of every Code model on each plan", () => {
  const table: unknown = JSON.parse(readFileSync(new URL("../../../docs/ai-providers.json", import.meta.url), "utf8"));
  assert.ok(isJsonObject(table) && Array.isArray(table.uses));
  const rows = table.uses.filter(isJsonObject).filter((row) => row.use === "Code");
  for (const plan of ["PRO", "ULTRA"]) {
    const listed = rows.flatMap((row) => Array.isArray(row.plans) && row.plans.includes(plan) && Array.isArray(row.models)
      ? row.models.map((model) => [String(model), row.providers] as const) : []);
    const code = allowedModels(plan).map((model) => [model, providerFor(model)?.only] as const);
    assert.deepEqual(new Map(listed), new Map(code));
  }
});

/** A model call whose report to the session fails. */
const callUnrecorded = (status: number) => forwardToOpenRouter(
  new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: OPENROUTER_MODEL.values().next().value }) }),
  KEY, async () => Response.json({}, { status }), () => Promise.reject(new Error("no object")),
);

test("a report that fails still hands the answer to the container, on every path", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  assert.equal((await callUnrecorded(200)).status, 200);
  assert.equal((await callUnrecorded(402)).status, 402);
  const unpinned = await forwardToOpenRouter(
    new Request("https://openrouter.ai/api/v1/messages", { method: "POST" }), KEY, async () => new Response("upstream"), () => Promise.reject(new Error("no object")),
  );
  assert.equal(await unpinned.text(), "upstream");
  assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [["code model answer not recorded"], ["code model refusal not recorded"], ["code model answer not recorded"]]);
});

test("the session's object takes the key proxy's report before anything else", async () => {
  const session = new CodeSession({ waitUntil: () => undefined }, {});
  const res = await session.fetch(new Request(`https://code-session${ANSWER_PATH}`, { method: "POST", body: JSON.stringify({ runId: "r", answered: true }) }));
  assert.equal(res.status, 202);
});
