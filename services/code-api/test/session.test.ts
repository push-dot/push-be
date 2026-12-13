import assert from "node:assert/strict";
import { test } from "node:test";

import type { AgentRunner, RunInput } from "../src/runner.ts";
import { MockRunner, pluginSnapshot } from "../src/runner.ts";
import { SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const OTHER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AT = "2026-12-12T00:00:00.000Z";

const tools: ToolEnv = { secret: "", origin: "", fetchImpl: fetch, nowMs: () => Date.parse(AT) };

function runtime(store: MemoryStore, runner: AgentRunner): SessionRuntime {
  return new SessionRuntime(store, runner, () => new Date(AT), tools);
}

async function sessionId(store: MemoryStore, userId = USER): Promise<string> {
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: userId, title: "Code", repoFullName: null, conversationId: null, approvalId: null, idempotencyKey: null, at: AT,
  });
  return id;
}

function call(rt: SessionRuntime, path: string, method: string, userId: string, session: string, body?: string, lastEventId?: string): Promise<Response> {
  const headers = new Headers({ "x-push-act-as": userId, "x-code-session": session });
  if (lastEventId) {headers.set("last-event-id", lastEventId);}
  return rt.fetch(new Request(`https://code-session${path}`, { method, headers, body }));
}

function noop(): void {}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function textOf(res: Response): Promise<string> {
  return Promise.race([
    res.text(),
    new Promise<string>((_, reject) => {
      setTimeout(() => { reject(new Error("stream timeout")); }, 2000);
    }),
  ]);
}

interface GatedRun {
  runner: AgentRunner;
  release: () => void;
}

function gateRunner(): GatedRun {
  let release: () => void = noop;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runner: AgentRunner = {
    async run(input, emit, signal) {
      await emit({ kind: "status", payload: { phase: "plugins", plugins: pluginSnapshot(input.plugins) } });
      await emit({ kind: "token", payload: { text: "partial" } });
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
        } else {
          const abort = (): void => { resolve(); };
          signal.addEventListener("abort", abort, { once: true });
          void gate.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        }
      });
      if (signal.aborted) {return "cancelled";}
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  return { runner, release };
}

test("a mock run streams plugin input, tool, diff, and done, then can be read back", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = runtime(store, mock);
  const id = await sessionId(store);
  const res = await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "add a handler" }));
  assert.equal(res.status, 200);
  const body = await textOf(res);
  assert.match(body, /"phase":"plugins"/);
  assert.match(body, /"id":"push-app"/);
  assert.match(body, /get_my_profile/);
  assert.doesNotMatch(body, /"id":"pstack"/);
  assert.match(body, /edit_file/);
  assert.match(body, /"type":"diff"/);
  assert.match(body, /"type":"done"/);
  const saved = await store.getSession(id);
  assert.equal(saved?.status, "completed");
  assert.equal(mock.seen[0]?.plugins.some((plugin) => plugin.id === "push-app"), true);
  assert.equal(mock.seen[0]?.plugins.some((plugin) => plugin.id === "pstack"), false);
  const messages = await store.listMessages(id);
  assert.equal(messages[0]?.role, "user");
  assert.equal(messages[1]?.role, "assistant");
});

test("installed skills are injected and a disabled Push App is not", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = runtime(store, mock);
  const id = await sessionId(store);
  await store.insertInstall({
    userId: USER, pluginId: "pstack", enabled: true, version: "1", config: {}, at: AT,
  });
  await store.insertInstall({
    userId: USER, pluginId: "push-app", enabled: false, version: "1", config: {}, at: AT,
  });
  const res = await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "plan it" }));
  await textOf(res);
  const plugins = mock.seen[0]?.plugins ?? [];
  assert.deepEqual(plugins.map((plugin) => plugin.id), ["pstack"]);
  const prove = plugins[0]?.bundle?.parts.find((part) => part.name === "principle-prove-it-works");
  assert.equal(prove?.kind, "rule");
  assert.match(prove?.body ?? "", /Prove It Works/);
  assert.equal(plugins.some((plugin) => plugin.id === "push-app"), false);
});

test("reconnect replays the live run and cancel stops it", async () => {
  const store = new MemoryStore();
  const { runner } = gateRunner();
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const first = await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "keep going" }));
  const opened = textOf(first);
  for (let i = 0; i < 50 && (await store.eventsAfter(id, 0)).length < 2; i += 1) {
    await sleep(10);
  }
  const active = await call(rt, "/active", "GET", USER, id, undefined, "1");
  assert.equal(active.status, 200);
  const followed = textOf(active);
  const cancelled = await call(rt, "/cancel", "POST", USER, id);
  assert.equal(cancelled.status, 200);
  const cancelBody: { data: { status: string } } = await cancelled.json();
  assert.equal(cancelBody.data.status, "idle");
  const replay = await followed;
  assert.match(replay, /"type":"token"/);
  assert.match(replay, /"type":"cancelled"/);
  assert.match(await opened, /cancelled/);
  const again = await call(rt, "/active", "GET", USER, id);
  assert.equal(again.status, 409);
});

test("a second message while running is busy, and another user cannot see the session", async () => {
  const store = new MemoryStore();
  const { runner, release } = gateRunner();
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const first = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "hold" }));
  for (let i = 0; i < 50 && (await store.getSession(id))?.status !== "running"; i += 1) {
    await sleep(10);
  }
  const busy = await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "again" }));
  assert.equal(busy.status, 409);
  const hidden = await call(rt, "/message", "POST", OTHER, id, JSON.stringify({ text: "nope" }));
  assert.equal(hidden.status, 404);
  release();
  await textOf(await first);
});

test("[[wait]] leaves the session waiting for input and [[fail]] marks it failed", async () => {
  const store = new MemoryStore();
  const rt = runtime(store, new MockRunner());
  const waiting = await sessionId(store);
  await textOf(await call(rt, "/message", "POST", USER, waiting, JSON.stringify({ text: "[[wait]]" })));
  assert.equal((await store.getSession(waiting))?.status, "waiting_input");
  const failed = await sessionId(store);
  await textOf(await call(rt, "/message", "POST", USER, failed, JSON.stringify({ text: "[[fail]]" })));
  assert.equal((await store.getSession(failed))?.status, "failed");
});

test("Push App tools are called as the session user when the plugin is enabled", async () => {
  const store = new MemoryStore();
  const seen: Array<string> = [];
  const toolEnv: ToolEnv = {
    secret: "internal-secret",
    origin: "https://gateway.example",
    fetchImpl: async (input, init) => {
      seen.push(new Request(input, init).headers.get("x-push-act-as") || "");
      return new Response(JSON.stringify({ data: { displayName: "Ada" } }), { status: 200, headers: { "content-type": "application/json" } });
    },
    nowMs: () => Date.parse(AT),
  };
  const runner: AgentRunner = {
    async run(input: RunInput, emit) {
      const profile = await input.callTool?.("get_my_profile", {}) ?? null;
      await emit({ kind: "tool", payload: { name: "get_my_profile", result: profile } });
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = new SessionRuntime(store, runner, () => new Date(AT), toolEnv);
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "who am I" })));
  assert.deepEqual(seen, [USER]);
  assert.match(body, /Ada/);
});
