import assert from "node:assert/strict";
import { test } from "node:test";

import { ContainerRunner } from "../src/agent.ts";
import type { Action } from "../src/actions.ts";
import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { MemoryNonceStore } from "../src/nonce.ts";
import { allowedModels, defaultModel } from "../src/models.ts";
import { SessionRuntime, localHost } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { DEFAULT_IDLE_MS, containerSandbox, idleMsOf } from "../src/sandbox.ts";
import type { ContainerLike } from "../src/sandbox.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEnv } from "../src/types.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

/** A container that fails the test the moment anything asks it to start or run a command. */
function tripwire() {
  const touched: Array<string> = [];
  const hit = (name: string) => async (): Promise<never> => { touched.push(name); throw new Error(`container.${name} was called`); };
  const container: ContainerLike = {
    running: false,
    images: { agent: "registry/agent:1" },
    start: () => { touched.push("start"); throw new Error("container.start was called"); },
    setInactivityTimeout: hit("setInactivityTimeout"),
    interceptOutboundHttps: hit("interceptOutboundHttps"),
    interceptAllOutboundHttp: hit("interceptAllOutboundHttp"),
    exec: hit("exec"),
  };
  return { container, touched };
}

test("CODE_IDLE_MS: default 10 min, clamped to 5..10 min, junk falls back to the default", () => {
  assert.equal(DEFAULT_IDLE_MS, 600_000);
  for (const value of [undefined, "", "  ", "abc", "NaN", "Infinity"]) {assert.equal(idleMsOf(value), 600_000);}
  assert.equal(idleMsOf("300000"), 300_000);
  assert.equal(idleMsOf(" 450000 "), 450_000);
  assert.equal(idleMsOf("600000"), 600_000);
  assert.equal(idleMsOf("1000"), 300_000);
  assert.equal(idleMsOf("-5"), 300_000);
  assert.equal(idleMsOf("3600000"), 600_000);
});

test("ready() sets the configured idle time and logs why a container starts, once, and not for a running one", async () => {
  const idle: Array<number> = [];
  let running = false;
  const container: ContainerLike = {
    get running() { return running; },
    images: { agent: "registry/agent:1" },
    start() { running = true; },
    setInactivityTimeout: async (ms) => { idle.push(ms); },
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () => undefined,
    exec: async () => ({ stdout: null, exitCode: Promise.resolve(0), kill: () => undefined }),
  };
  const sandbox = containerSandbox(container, "standard-2", Date.now, undefined, 300_000);
  const lines: Array<string> = [];
  const info = console.info;
  console.info = (line: string) => { lines.push(line); };
  try {
    const signal = new AbortController().signal;
    await sandbox.ready(signal, { sessionId: "s-1", reason: "publish" });
    await sandbox.ready(signal, { sessionId: "s-1", reason: "run" });
  } finally {
    console.info = info;
  }
  assert.deepEqual(idle, [300_000, 300_000]);
  assert.deepEqual(lines, [JSON.stringify({ event: "code_container_start", sessionId: "s-1", reason: "publish", instance: "standard-2" })]);
});

async function setup() {
  const store = new MemoryStore();
  const { container, touched } = tripwire();
  const tools: ToolEnv = {
    secret: "s", origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime(),
    binding: { fetch: async () => Response.json({ data: { url: "https://github.com/push/app/issues/13", number: 13, as: "app" } }, { status: 201 }) },
  };
  const runner = new ContainerRunner({ sandbox: containerSandbox(container), core: () => { throw new Error("core was asked for a run"); } });
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  const deps: CodeDeps = { store, termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(), tools };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const call = async (method: string, path: string, body = "", key = "") => {
    const res = await handle(await signedRequest(method, path, body, { key }), env, deps);
    return { status: res.status, text: await res.text() };
  };
  const id = crypto.randomUUID();
  await store.insertSession({ id, ownerUserId: USER, title: "t", repoFullName: "push/app", conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: NOW.toISOString() });
  await store.addMessage({ id: crypto.randomUUID(), sessionId: id, role: "user", body: "hi", at: NOW.toISOString() });
  await store.addEvent({ sessionId: id, kind: "token", payload: { text: "hello" }, at: NOW.toISOString() });
  const action = (n: number): Action => ({
    id: crypto.randomUUID(), sessionId: id, type: "issue", status: "PENDING", repo: "push/app", target: { kind: "pull_request", number: 7, url: "https://github.com/push/app/pull/7" }, title: `Flaky ${n}`, body: "Seen twice.",
    merge: null, result: null, actedAs: null, error: null, idempotencyKey: null, createdAt: NOW.toISOString(), decidedAt: null,
  });
  const [toApprove, toDiscard] = [action(1), action(2)];
  await store.insertAction(toApprove);
  await store.insertAction(toDiscard);
  return { store, id, call, touched, toApprove, toDiscard };
}

test("reads and decisions that need no run never start or use the container", async () => {
  const api = await setup();
  const base = `/api/v1/code/sessions/${api.id}`;
  // session list, session read (messages + events), plugins list
  assert.equal((await api.call("GET", "/api/v1/code/sessions")).status, 200);
  const read = await api.call("GET", base);
  assert.equal(read.status, 200);
  assert.ok(read.text.includes("hello") && read.text.includes("\"hi\""));
  assert.equal((await api.call("GET", `${base}?after=0`)).status, 200);
  assert.equal((await api.call("GET", `${base}/actions`)).status, 200);
  // model list: a pure function of the plan, no route reaches the runner
  assert.ok(allowedModels("PRO").length > 0);
  assert.ok(defaultModel("PRO"));
  // pending actions: approve (core, not the container) and discard
  assert.equal((await api.call("POST", `${base}/actions/${api.toApprove.id}/approve`, "{}", "k-1")).status, 200);
  assert.equal((await api.call("POST", `${base}/actions/${api.toDiscard.id}/discard`, "{}")).status, 200);
  assert.deepEqual(api.touched, []);
});
