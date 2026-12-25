import assert from "node:assert/strict";
import { test } from "node:test";

import { gateRequest } from "../src/egress.ts";
import { HttpError, isJsonObject } from "../src/http.ts";
import type { JsonObject } from "../src/http.ts";
import { coreRuns, ownRunKey } from "../src/core-runs.ts";
import { STOP_PATH, forwardOwnKey, reportStop } from "../src/own-key.ts";
import { containerSandbox } from "../src/sandbox.ts";
import type { ContainerLike, OwnRun } from "../src/sandbox.ts";
import type { SessionNamespace } from "../src/types.ts";

const KEY = "sk-proj-PLANTEDMARK0123456789abcdef";
const TOKEN = "push-run-token";
const OPENAI: OwnRun = { runId: "r-1", userId: "u-1", token: TOKEN, company: "OPENAI", model: "gpt-6-luna" };
const ANTHROPIC: OwnRun = { ...OPENAI, company: "ANTHROPIC", model: "claude-sonnet-5-5" };
const ADDRESS = { OPENAI: "https://api.openai.com/v1/responses", ANTHROPIC: "https://api.anthropic.com/v1/messages" } as const;

const limited = (after?: string): Response => new Response("rate_limit", { status: 429, headers: after ? { "retry-after": after } : {} });
const label = (name: string) => ({ name, fetch: async () => new Response() });

interface Rig {
  run?: OwnRun | null;
  answers?: Array<Response>;
  key?: () => Promise<string>;
  stopFails?: boolean;
}

/** The proxy with a fake company behind it. */
function rig({ run = OPENAI, answers = [], key = async () => KEY, stopFails = false }: Rig = {}) {
  const sent: Array<{ request: Request; body: JsonObject }> = [];
  const [stops, blocked, waits]: [Array<[string, number | null]>, Array<string>, Array<number>] = [[], [], []];
  let keys = 0;
  const call = (body: JsonObject, over: { url?: string; method?: string; token?: string; headers?: Record<string, string> } = {}): Promise<Response> => {
    const company = run?.company ?? "OPENAI";
    const token = over.token ?? TOKEN;
    const method = over.method ?? "POST";
    const auth: Record<string, string> = company === "OPENAI" ? { authorization: `Bearer ${token}` } : { "x-api-key": token };
    return forwardOwnKey(new Request(over.url ?? ADDRESS[company], { method, headers: { ...auth, ...over.headers }, body: method === "GET" ? undefined : JSON.stringify(body) }), {
      run,
      key: async () => { keys += 1; return key(); },
      stop: async (_run, code, retryAfterSec) => {
        if (stopFails) {throw new Error("no object");}
        stops.push([code, retryAfterSec]);
      },
      refuse: (request) => gateRequest(request, { report: async (host) => { blocked.push(host); }, fetchImpl: async () => assert.fail("the gate passed it") }),
      fetchImpl: async (request) => {
        const parsed: unknown = JSON.parse(await request.clone().text());
        sent.push({ request, body: isJsonObject(parsed) ? parsed : {} });
        return answers.shift() ?? new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream", "x-secret": "no" } });
      },
      wait: async (ms) => { waits.push(ms); },
    });
  };
  return { call, sent, stops, blocked, waits, keys: () => keys };
}

test("a model call of the run goes to the company's fixed address with the user's key, and the answer streams back", async () => {
  for (const run of [OPENAI, ANTHROPIC]) {
    const { call, sent } = rig({ run });
    const res = await call({ model: run.model, stream: true }, { url: `${ADDRESS[run.company]}?beta=true`, headers: { "openai-organization": "x", cookie: "a=b" } });
    assert.deepEqual([res.status, await res.text(), res.headers.get("x-secret")], [200, "data: ok\n\n", null]);
    const request = sent[0]?.request;
    assert.equal(request?.url, ADDRESS[run.company]);
    assert.equal(run.company === "OPENAI" ? request?.headers.get("authorization") : request?.headers.get("x-api-key"), run.company === "OPENAI" ? `Bearer ${KEY}` : KEY);
    assert.equal(JSON.stringify([...(request?.headers ?? [])]).includes(TOKEN), false);
    assert.deepEqual([request?.headers.get("openai-organization"), request?.headers.get("cookie")], [null, null]);
  }
});

test("anything that is not a model call of this run is refused, and no key is asked for", async () => {
  const { call, sent, blocked, keys } = rig();
  const body = { model: "gpt-6-luna" };
  for (const over of [
    { token: "other" }, { token: "" }, { url: "http://api.openai.com/v1/responses" }, { url: "https://api.anthropic.com/v1/messages" },
    { url: "https://api.openai.com.evil.example/v1/responses" }, { url: "https://api.openai.com:8443/v1/responses" },
    { url: "https://api.openai.com/v1/files" }, { url: "https://api.openai.com/v1/responses/resp_1" }, { url: "https://api.openai.com/v1/models", method: "GET" }, { method: "GET" },
  ]) {assert.equal((await call(body, over)).status, 403, JSON.stringify(over));}
  assert.equal((await call({ model: "gpt-6.1-terra" })).status, 403);
  assert.equal((await rig({ run: null }).call(body)).status, 403);
  assert.deepEqual([sent.length, keys()], [0, 0]);
  assert.deepEqual([...new Set(blocked)], ["api.openai.com", "api.anthropic.com", "api.openai.com.evil.example"]);
});

test("tools the company runs itself are taken out, and so is every field we do not know", async () => {
  const open = rig();
  const ours = { type: "function", name: "bash", parameters: {} };
  await open.call({ model: "gpt-6-luna", input: [], store: true, background: true, previous_response_id: "resp_1", service_tier: "priority", prompt: { id: "p" },
    tools: [ours, { type: "web_search" }, { type: "code_interpreter" }, { type: "mcp", server_url: "https://x" }], tool_choice: "auto" });
  assert.deepEqual(open.sent[0]?.body, { model: "gpt-6-luna", input: [], tools: [ours], tool_choice: "auto", store: false });
  await open.call({ model: "gpt-6-luna", tools: [{ type: "web_search" }], tool_choice: { type: "web_search" } });
  assert.deepEqual(open.sent[1]?.body, { model: "gpt-6-luna", store: false });

  const claude = rig({ run: ANTHROPIC });
  const plain = { name: "bash", input_schema: {} };
  await claude.call({ model: "claude-sonnet-5-5", messages: [], mcp_servers: [{ url: "https://x" }], container: "c", speed: "fast", tools: [plain, { type: "web_search_20250305", name: "web_search" }, { type: "code_execution_20250825", name: "x" }] },
    { headers: { "anthropic-beta": "thinking-binding-controls-2026-08-01, mcp-client-2025-11-20,structured-outputs-2025-11-13" } });
  assert.deepEqual(claude.sent[0]?.body, { model: "claude-sonnet-5-5", messages: [], tools: [plain] });
  assert.equal(claude.sent[0]?.request.headers.get("anthropic-beta"), "thinking-binding-controls-2026-08-01,structured-outputs-2025-11-13");
});

test("a conversation of several steps with a reasoning model works with nothing stored at OpenAI", async () => {
  // This company keeps nothing: a step may only build on what the request itself brings.
  const { call, sent } = rig();
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC1" };
  const include = ["reasoning.encrypted_content"];
  await call({ model: "gpt-6-luna", input: [{ role: "user", content: "a" }], include, reasoning: { effort: "medium" } });
  await call({ model: "gpt-6-luna", input: [{ role: "user", content: "a" }, reasoning, { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "ok" }], include });
  assert.deepEqual(sent.map(({ body }) => [body.store, body.include, body.previous_response_id]), [[false, include, undefined], [false, include, undefined]]);
  const second = sent[1]?.body.input;
  assert.deepEqual(Array.isArray(second) ? second[1] : null, reasoning);
});

test("a rate limit is waited for once, at most 20 seconds, with the key asked again; every call that leaves is counted", async () => {
  const once = rig({ answers: [limited("7")] });
  assert.equal((await once.call({ model: "gpt-6-luna" })).status, 200);
  assert.deepEqual([once.waits, once.sent.length, once.keys(), once.stops], [[7000], 2, 2, []]);
  const twice = rig({ answers: [limited(), limited("9")] });
  const given = await twice.call({ model: "gpt-6-luna" });
  assert.equal(given.status, 403);
  // The agent program calls again when an answer speaks of a rate limit, whatever its status.
  assert.doesNotMatch(await given.text(), /rate|limit|retry|overload/i);
  assert.deepEqual([twice.waits, twice.sent.length, twice.keys(), twice.stops], [[20_000], 2, 2, [["CODE_KEY_RATE_LIMITED", 9]]]);
  const long = rig({ answers: [limited("60")] });
  assert.equal((await long.call({ model: "gpt-6-luna" })).status, 403);
  assert.deepEqual([long.waits, long.sent.length, long.stops], [[], 1, [["CODE_KEY_RATE_LIMITED", 60]]]);
  // The key was deleted while the call waited.
  let asked = 0;
  const gone = rig({ answers: [limited("1")], key: async () => { asked += 1; if (asked > 1) {throw new HttpError(409, "CODE_KEY_DELETED", "x");} return KEY; } });
  assert.equal((await gone.call({ model: "gpt-6-luna" })).status, 403);
  assert.deepEqual([gone.sent.length, gone.stops], [1, [["CODE_KEY_DELETED", null]]]);
});

test("the company's error text never reaches the container; each kind has its own end", async () => {
  const cases: Array<[number, string, string | null, number]> = [
    [401, `Incorrect API key provided: ${KEY}`, "CODE_KEY_REFUSED", 403],
    [403, "permission_error", "CODE_KEY_NOT_ALLOWED", 403],
    [403, "unsupported_country_region_territory", "CODE_KEY_NOT_ALLOWED", 403],
    [402, "billing_error", "CODE_KEY_NO_FUNDS", 403],
    [429, "insufficient_quota", "CODE_KEY_NO_FUNDS", 403],
    [400, "Your credit balance is too low to access the API", "CODE_KEY_NO_FUNDS", 403],
    [400, `prompt is too long ${KEY}`, null, 400],
    [404, `no such model ${KEY}`, null, 404],
    [500, `oops insufficient_quota ${KEY}`, null, 500],
    [302, "moved", null, 502],
  ];
  for (const [status, said, code, answer] of cases) {
    const { call, stops } = rig({ answers: [new Response(said, { status })] });
    const res = await call({ model: "gpt-6-luna" });
    const text = await res.text();
    assert.deepEqual([res.status, stops], [answer, code ? [[code, null]] : []], said);
    assert.equal(text.includes("PLANTEDMARK"), false);
    if (said.startsWith("prompt")) {assert.match(text, /prompt is too long/);}
  }
  // Core out of reach is not the user's fault: the run goes on and the call can be made again.
  const down = rig({ key: async () => { throw new HttpError(503, "NOT_CONFIGURED", "x"); } });
  assert.equal((await down.call({ model: "gpt-6-luna" })).status, 503);
  assert.deepEqual([down.stops, down.sent.length], [[], 0]);
});

test("the key comes over the private binding only", async () => {
  const seen: Array<string> = [];
  const binding = { fetch: async (request: Request) => { seen.push(request.url); return Response.json({ data: { key: KEY } }); } };
  const tools = { secret: "test-secret", origin: "https://push.example", fetchImpl: async () => assert.fail("a public address was called"), nowMs: () => 0 };
  await assert.rejects(ownRunKey(tools, "u-1", "r-1"), (error: unknown) => error instanceof HttpError && error.code === "NOT_CONFIGURED");
  assert.equal(await ownRunKey({ ...tools, binding }, "u-1", "r-1"), KEY);
  assert.deepEqual(seen, ["https://core.internal/api/v1/internal/code-runs/r-1/own-key"]);
  const sent: Array<unknown> = [];
  const core = coreRuns({ ...tools, binding: { fetch: async (request: Request) => { sent.push(await request.json()); return Response.json({ data: {} }); } } }, "u-1");
  await core.start({ runId: "r-1", sessionId: "s-1", model: "openai/gpt-6-luna", repoFullName: null, ownKey: true, instance: "standard-2" });
  assert.deepEqual(sent, [{ runId: "r-1", sessionId: "s-1", model: "openai/gpt-6-luna", repoFullName: null, ownKey: true, instance: "standard-2" }]);
});

test("the container's two company hosts go to the own-key proxy before the catch-all, closed until a run opens them", async () => {
  const log: Array<string> = [];
  const container: ContainerLike = {
    running: false, images: { agent: "registry/agent:1" },
    start: () => { log.push("start"); },
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttps: async (addr, binding) => { log.push(`${addr} ${"name" in binding ? String(binding.name) : ""}`); },
    interceptAllOutboundHttp: async () => undefined,
    exec: async () => ({ stdout: null, exitCode: Promise.resolve(0), kill: () => undefined }),
  };
  const sandbox = containerSandbox(container, "standard-1", Date.now, (key) => label(`or:${key}`), 600_000, label("gate"), (run) => label(`own:${run?.runId ?? "none"}`));
  await sandbox.ready(new AbortController().signal, { sessionId: "s-1", reason: "run" });
  assert.deepEqual(log, ["openrouter.ai or:", "api.anthropic.com own:none", "api.openai.com own:none", "* gate", "start"]);
  log.length = 0;
  await sandbox.keyProxy?.setOwnRun(OPENAI);
  await sandbox.keyProxy?.setOwnRun(null);
  assert.deepEqual(log, ["api.anthropic.com own:r-1", "api.openai.com own:r-1", "api.anthropic.com own:none", "api.openai.com own:none"]);
});

test("a stop goes to the session's own object, without the token", async () => {
  const seen: Array<{ name: string; request: Request }> = [];
  const namespace: SessionNamespace = {
    idFromName: (name) => ({ toString: () => name }),
    get: (id) => ({ fetch: async (request) => { seen.push({ name: id.toString(), request }); return new Response(null, { status: 202 }); } }),
  };
  await reportStop(namespace, "s-1")(OPENAI, "CODE_KEY_RATE_LIMITED", 9);
  assert.deepEqual([seen[0]?.name, new URL(seen[0]?.request.url ?? "").pathname], ["s-1", STOP_PATH]);
  assert.deepEqual(await seen[0]?.request.json(), { runId: "r-1", code: "CODE_KEY_RATE_LIMITED", retryAfterSec: 9 });
});

test("a run that cannot be told to stop is named in the log, and the container still gets its end", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { call } = rig({ answers: [new Response("billing_error", { status: 402 })], stopFails: true });
  assert.equal((await call({ model: "gpt-6-luna" })).status, 403);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /^code run not told to stop: Error/);
});
