// Staging starts no Code machine unless CODE_MACHINES_UNTIL is ahead: at the handler and again at the sandbox.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { ContainerRunner } from "../src/agent.ts";
import type { CoreRuns } from "../src/core-runs.ts";
import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { MemoryNonceStore } from "../src/nonce.ts";
import type { RunnerEvent } from "../src/runner.ts";
import { containerSandbox } from "../src/sandbox.ts";
import type { ContainerLike } from "../src/sandbox.ts";
import { localHost, SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEnv } from "../src/types.ts";
import { MockRunner } from "./mock-runner.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const tools: ToolEnv = { secret: SECRET, origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime() };
const AHEAD = new Date(NOW.getTime() + 60_000).toISOString();
const PAST = new Date(NOW.getTime() - 60_000).toISOString();
const CLOSED: Partial<CodeEnv> = { CODE_MACHINES: "closed" };
const NONCE = "bbbbbbbb-0000-4000-8000-000000000001";

function app(machines: Partial<CodeEnv>) {
  const store = new MemoryStore();
  const runner = new MockRunner();
  const deps: CodeDeps = {
    store, termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null,
    host: localHost(new SessionRuntime(store, runner, () => NOW, tools)), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
  };
  const call = async (method: string, path: string, body = "", options: Parameters<typeof signedRequest>[3] = {}, env = machines) => {
    const res = await handle(await signedRequest(method, path, body, options), { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true", ...env }, deps);
    return { status: res.status, text: await res.text() };
  };
  const session = async (): Promise<string> => {
    const id = crypto.randomUUID();
    await store.insertSession({ id, ownerUserId: USER, title: "t", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: NOW.toISOString() });
    await store.addMessage({ id: crypto.randomUUID(), sessionId: id, role: "user", body: "hi", at: NOW.toISOString() });
    return id;
  };
  return { store, runner, call, session };
}

const CREATE = JSON.stringify({ title: "t", text: "ship it" });

test("closed: a new session, a message and publishing are refused before anything is written or used", async () => {
  const api = app(CLOSED);
  const id = await api.session();
  const starts: Array<[string, string, Parameters<typeof signedRequest>[3]]> = [
    ["/api/v1/code/sessions", CREATE, { nonce: NONCE }],
    ["/internal/code/sessions", CREATE, { audience: "internal", key: "approval:1" }],
    [`/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "more" }), {}],
    [`/api/v1/code/sessions/${id}/publish/approve`, "{}", { key: "k-1" }],
  ];
  for (const [path, body, options] of starts) {
    const res = await api.call("POST", path, body, options);
    assert.equal(res.status, 403, path);
    assert.match(res.text, /"code":"CODE_MACHINES_OFF"/, path);
  }

  assert.equal((await api.store.listSessions(USER, 10)).length, 1);
  assert.equal((await api.store.listMessages(id)).length, 1);
  assert.equal(api.runner.seen.length, 0);
  // The refused request did not use its nonce.
  assert.equal((await api.call("POST", "/api/v1/code/sessions", CREATE, { nonce: NONCE }, {})).status, 201);
});

test("closed: reading, stopping and ending answer as before", async () => {
  const api = app(CLOSED);
  const id = await api.session();
  const base = `/api/v1/code/sessions/${id}`;

  assert.equal((await api.call("GET", "/api/v1/code/sessions")).status, 200);
  const read = await api.call("GET", base);
  assert.equal(read.status, 200);
  assert.ok(read.text.includes("\"hi\""));
  assert.equal((await api.call("POST", `${base}/stream/cancel`)).status, 200);
  const end = await api.call("POST", `/internal/code/sessions/${id}/end`, JSON.stringify({ code: "CODE_KEY_DELETED" }), { audience: "internal" });
  assert.equal(end.status, 202);
});

const createdUnder = async (env: Partial<CodeEnv>): Promise<number> => (await app(env).call("POST", "/api/v1/code/sessions", CREATE)).status;

test("a machine starts only before CODE_MACHINES_UNTIL, and always where the switch is not set", async () => {
  assert.equal(await createdUnder({ ...CLOSED, CODE_MACHINES_UNTIL: AHEAD }), 201);
  for (const until of [PAST, "", "soon"]) {assert.equal(await createdUnder({ ...CLOSED, CODE_MACHINES_UNTIL: until }), 403, until);}
  assert.equal(await createdUnder({}), 201);
  assert.equal(await createdUnder({ CODE_MACHINES: "open" }), 201);
});

function machine(running: boolean) {
  const touched: Array<string> = [];
  const note = (name: string) => async (): Promise<void> => { touched.push(name); };
  let up = running;
  const container: ContainerLike = {
    get running() { return up; },
    images: { agent: "registry/agent:1" },
    start: () => { up = true; touched.push("start"); },
    setInactivityTimeout: note("idle"),
    interceptOutboundHttps: note("intercept"),
    interceptAllOutboundHttp: note("intercept"),
    exec: async () => {
      if (!up) {throw new Error("the container is not running");}
      return { stdout: null, exitCode: Promise.resolve(0), kill: () => undefined };
    },
  };
  const gate = { fetch: async () => new Response() };
  const sandbox = containerSandbox(container, "standard-2", Date.now, () => gate, 300_000, gate, undefined, () => true);
  return { sandbox, touched };
}

test("the sandbox starts no container with machines off, and keeps using one that runs", async () => {
  const signal = new AbortController().signal;
  const why = { sessionId: "s-1", reason: "run" } as const;
  const cold = machine(false);

  await assert.rejects(cold.sandbox.ready(signal, why), { code: "CODE_MACHINES_OFF" });
  assert.deepEqual(cold.touched, []);

  const warm = machine(true);
  await warm.sandbox.ready(signal, why);
  assert.deepEqual(warm.touched, ["idle"]);
});

test("a run whose machine is refused fails with CODE_MACHINES_OFF, is waived and is not told as lost", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const settled: Array<{ waive: boolean | undefined; lost: unknown }> = [];
  const core: CoreRuns = {
    start: async () => ({ githubToken: null, purchasedCredits: false }),
    key: async () => "run-key",
    settle: async (_runId, _usage, _instance, waive, _keyRefused, _providerRefused, lost) => { settled.push({ waive, lost }); return true; },
    changes: async () => undefined,
    lost: async () => ({ free: false, changes: false }),
    openPullRequest: async () => "",
    pushToken: async () => ({ token: "t", as: "app" }),
  };
  const events: Array<RunnerEvent> = [];
  const runner = new ContainerRunner({ sandbox: machine(false).sandbox, core: () => core });

  const outcome = await runner.run(
    { sessionId: "s-1", userId: USER, prompt: "hi", model: "anthropic/claude-sonnet-5-5", repoFullName: null, prUrl: null, plugins: [] },
    async (event) => { events.push(event); }, new AbortController().signal,
  );

  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "CODE_MACHINES_OFF");
  assert.deepEqual(settled, [{ waive: true, lost: undefined }]);
});

test("wrangler.jsonc closes machines on staging only", () => {
  const source = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replaceAll(/^\s*\/\/.*$/gm, "");
  const config: { vars: Record<string, string>; env: { staging: { vars: Record<string, string> } } } = JSON.parse(source);

  assert.equal(config.env.staging.vars.CODE_MACHINES, "closed");
  assert.equal(config.env.staging.vars.CODE_IDLE_MS, "300000");
  assert.ok(!("CODE_MACHINES" in config.vars));
});
