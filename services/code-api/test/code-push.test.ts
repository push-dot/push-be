import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { JsonObject } from "../src/http.ts";
import type { CodeEvent } from "../src/types.ts";
import type { AgentRunner, RunInput, RunOutcome, RunnerEvent } from "../src/runner.ts";
import { resolveEnabled } from "../src/plugins.ts";
import { SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";
const ACTION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PUBLISH = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

/** Ends each way by a tag in the prompt. `[[gate]]` holds the end until `open()` is called. */
class Scripted implements AgentRunner {
  open: () => void = () => undefined;
  /** Called between a pending action and the end, so a test can move its clock. */
  tick: () => void | Promise<void> = () => undefined;
  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal?: AbortSignal): Promise<RunOutcome> {
    const has = (tag: string): boolean => input.prompt.includes(tag);
    if (has("[[gate]]")) {
      await new Promise<void>((resolve) => {
        this.open = resolve;
        // A stopped run must end, or POST /cancel would wait for it forever.
        signal?.addEventListener("abort", () => { resolve(); }, { once: true });
      });
    }
    if (has("[[throw]]")) {throw new Error("boom");}
    if (has("[[fail]]")) {await emit({ kind: "error", payload: { code: "AGENT_FAILED" } }); return "failed";}
    if (has("[[stop]]")) {return "cancelled";}
    if (has("[[action]]")) {
      await emit({ kind: "action_pending", payload: { actionId: ACTION, actionType: "merge" } });
      await this.tick();
    }
    await emit({ kind: "done", payload: has("[[publish]]") ? { summary: "ok", publishId: PUBLISH } : { summary: "ok" } });
    return "completed";
  }
}

type Sent = { path: string; user: string; body: JsonObject };

/** How a streaming client goes away before the run ends: cancels its body, aborts its request, or its stream breaks with no event to notice. */
type Drop = "cancel" | "abort" | "broken" | "stalled" | "drained";

class BrokenStream extends MemoryStore {
  override async eventsAfter(): Promise<Array<CodeEvent>> { throw new Error("replay failed"); }
}

async function run(prompt: string, options: { status?: number; stream?: boolean; drop?: Drop; cancel?: boolean } = {}) {
  const sent: Array<Sent> = [];
  const tasks: Array<Promise<unknown>> = [];
  const tools: ToolEnv = {
    secret: "s3cret", origin: "", fetchImpl: fetch, nowMs: () => Date.parse(AT),
    binding: {
      fetch: async (request: Request) => {
        sent.push({ path: new URL(request.url).pathname, user: request.headers.get("x-push-act-as") ?? "", body: await request.json() });
        return options.status ? new Response("{}", { status: options.status }) : Response.json({ data: { id: "n" } }, { status: 201 });
      },
    },
  };
  const runner = new Scripted();
  const store = options.drop === "broken" ? new BrokenStream() : new MemoryStore();
  await resolveEnabled(store, USER, AT);
  let clock = Date.parse(AT);
  const runtime = new SessionRuntime(store, runner, () => new Date(clock), tools, (task) => { tasks.push(task); });
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: USER, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  const abort = new AbortController();
  const res = await runtime.fetch(new Request("https://code-session/" + (options.stream || options.drop ? "message" : "start"), {
    method: "POST",
    signal: abort.signal,
    headers: { "x-push-act-as": USER, "x-code-session": id, "content-type": "application/json" },
    body: JSON.stringify({ text: prompt }),
  }));
  if (options.drop === "cancel") {await res.body?.cancel();}
  if (options.drop === "abort") {abort.abort();}
  // The reader never pulls and never cancels: only the full queue shows the client is gone.
  if (options.drop === "stalled") {runner.tick = () => { clock += 16_000; };}
  // The reader drains the full queue, then the clock passes 15 s: a live reader must not be dropped.
  if (options.drop === "drained") {
    const reader = res.body?.getReader();
    runner.tick = async () => { await reader?.read(); clock += 16_000; };
  }
  if (options.drop === "broken") {await new Promise<void>((resolve) => { setTimeout(resolve, 5); });}
  if (options.stream || options.drop) {runner.open();}
  if (options.stream) {await res.text();}
  if (options.cancel) {await post(runtime, id, "cancel");}
  await settle(tasks);
  return { sent, id, store, runtime, tasks };
}

async function settle(tasks: Array<Promise<unknown>>): Promise<void> {
  for (let seen = 0; seen < tasks.length;) {
    seen = tasks.length;
    await Promise.allSettled(tasks);
  }
}

const post = (runtime: SessionRuntime, id: string, path: "cancel" | "active"): Promise<Response> =>
  runtime.fetch(new Request(`https://code-session/${path}`, {
    method: path === "cancel" ? "POST" : "GET",
    headers: { "x-push-act-as": USER, "x-code-session": id },
  }));

/** A session left "running" with no live run, as after a restart. */
async function lost(path: "cancel" | "active") {
  const { sent, id, store, runtime, tasks } = await run("go");
  await store.setStatus(id, "running", AT, null);
  const res = await post(runtime, id, path);
  await settle(tasks);
  return { sent, status: res.status, session: await store.getSession(id) };
}

const bodies = (sent: Array<Sent>) => sent.map((item) => item.body);

/** A run that emits one status, waits for `release()`, then ends with or without a publish. */
class QuietRun implements AgentRunner {
  private readonly gate: Promise<void>;
  private open: () => void = () => undefined;
  private readonly withPublish: boolean;
  constructor(withPublish = true) {
    this.withPublish = withPublish;
    this.gate = new Promise((resolve) => { this.open = resolve; });
  }
  release(): void { this.open(); }
  async run(_input: RunInput, emit: (event: RunnerEvent) => Promise<void>): Promise<RunOutcome> {
    await emit({ kind: "status", payload: { phase: "running" } });
    await this.gate;
    await emit({ kind: "done", payload: this.withPublish ? { summary: "ok", publishId: PUBLISH } : { summary: "ok" } });
    return "completed";
  }
}

/**
 * Opens a stream on a quiet run, takes the first event, then advances `seconds`
 * with no events. `pull` reads each keepalive ping; otherwise the reader stops.
 */
async function quiet(t: TestContext, options: {
  pull: boolean;
  seconds: number;
  watchIntervals?: boolean;
  publish?: boolean;
  inspect?: (state: { reader: ReadableStreamDefaultReader<Uint8Array>; runtime: SessionRuntime; id: string; active: () => number }) => Promise<void>;
}) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let active = 0;
  if (options.watchIntervals) {
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof setInterval>): ReturnType<typeof setInterval> => {
      active += 1;
      return realSet(...args);
    });
    t.mock.method(globalThis, "clearInterval", (...args: Parameters<typeof clearInterval>): void => {
      active -= 1;
      realClear(...args);
    });
  }
  const sent: Array<Sent> = [];
  const tasks: Array<Promise<unknown>> = [];
  const tools: ToolEnv = {
    secret: "s3cret", origin: "", fetchImpl: fetch, nowMs: () => Date.parse(AT),
    binding: {
      fetch: async (request: Request) => {
        sent.push({ path: new URL(request.url).pathname, user: request.headers.get("x-push-act-as") ?? "", body: await request.json() });
        return Response.json({ data: { id: "n" } }, { status: 201 });
      },
    },
  };
  const runner = new QuietRun(options.publish);
  const store = new MemoryStore();
  await resolveEnabled(store, USER, AT);
  let clock = Date.parse(AT);
  const runtime = new SessionRuntime(store, runner, () => new Date(clock), tools, (task) => { tasks.push(task); });
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: USER, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  const res = await runtime.fetch(new Request("https://code-session/message", {
    method: "POST",
    headers: { "x-push-act-as": USER, "x-code-session": id, "content-type": "application/json" },
    body: JSON.stringify({ text: "go" }),
  }));
  assert.equal(res.status, 200);
  const reader = res.body?.getReader();
  assert.ok(reader);
  assert.equal((await reader.read()).done, false);
  for (let elapsed = 0; elapsed < options.seconds; elapsed += 5) {
    clock += 5000;
    t.mock.timers.tick(5000);
    if (options.pull) {assert.equal((await reader.read()).done, false);}
  }
  if (options.inspect) {await options.inspect({ reader, runtime, id, active: () => active });}
  const live = active;
  runner.release();
  if (options.pull) {
    const decoder = new TextDecoder();
    let body = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {break;}
      body += decoder.decode(chunk.value, { stream: true });
    }
    assert.match(body, /"type":"done"/);
  }
  // Let the run end and the push decision happen before cleaning up a reader that stopped.
  for (let seen = 0; seen < tasks.length;) {
    seen = tasks.length;
    await Promise.allSettled(tasks);
  }
  if (!options.pull) {await reader.cancel();}
  return { sent, id, store, live, active: () => active };
}

test("done with a publish pushes once, as the session owner", async () => {
  const { sent, id } = await run("go [[publish]]");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, "/api/v1/internal/notifications/code");
  assert.equal(sent[0].user, USER);
  assert.deepEqual({ ...sent[0].body, runId: "x" }, { userId: USER, sessionId: id, runId: "x", outcome: "done" });
  assert.match(String(sent[0].body.runId), /^[0-9a-f-]{36}$/);
});

test("done without a publish pushes nothing", async () => {
  assert.deepEqual((await run("go")).sent, []);
});

test("failed, thrown and stopped runs push failed or stopped", async () => {
  assert.deepEqual(bodies((await run("[[fail]]")).sent).map((body) => body.outcome), ["failed"]);
  assert.deepEqual(bodies((await run("[[throw]]")).sent).map((body) => body.outcome), ["failed"]);
  assert.deepEqual(bodies((await run("[[stop]]")).sent).map((body) => body.outcome), ["stopped"]);
});

test("a run its own user stopped pushes nothing", async () => {
  const { sent, id, store } = await run("[[gate]]", { cancel: true });
  // Core hears of the stop; the phone gets nothing.
  assert.deepEqual(sent.map((item) => item.path), ["/api/v1/internal/code-runs/lost"]);
  const events = await store.eventsAfter(id, 0);
  assert.deepEqual(events.filter((event) => event.kind === "cancelled").map((event) => event.payload), [{ reason: "client" }]);
  const session = await store.getSession(id);
  assert.equal(session?.status, "idle");
  assert.equal(session?.outcome, "cancelled");
});

test("a user stop of a lost run pushes nothing", async () => {
  const { sent, status, session } = await lost("cancel");
  assert.equal(status, 202);
  assert.equal(session?.outcome, "cancelled");
  // Core hears of the stop; the phone gets nothing.
  assert.deepEqual(sent.map((item) => [item.path, item.body.stopped]), [["/api/v1/internal/code-runs/lost", true]]);
});

test("a lost run found by GET /active pushes failed", async () => {
  const { sent, status, session } = await lost("active");
  assert.equal(status, 409);
  assert.equal(session?.status, "failed");
  assert.deepEqual(bodies(sent).map((body) => body.outcome).filter(Boolean), ["failed"]);
});

test("a pending action pushes with its id and type", async () => {
  const { sent } = await run("[[action]]");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.outcome, "action");
  assert.equal(sent[0].body.actionId, ACTION);
  assert.equal(sent[0].body.actionType, "merge");
});

test("a core error does not fail the run", async () => {
  const errors: Array<string> = [];
  const original = console.error;
  console.error = (line: string) => { errors.push(String(line)); };
  try {
    const { sent, id, store } = await run("go [[publish]]", { status: 500 });
    assert.equal(sent.length, 1);
    assert.equal((await store.getSession(id))?.status, "completed");
  } finally {
    console.error = original;
  }
  assert.equal(errors.some((line) => line.startsWith("code push failed")), true);
  assert.equal(errors.some((line) => line.includes("s3cret")), false);
});

test("a done run logs one code push decision as sent", async () => {
  const infos: Array<string> = [];
  const original = console.info;
  console.info = (line: string) => { infos.push(String(line)); };
  let sessionId = "";
  try {
    const { id } = await run("go [[publish]]");
    sessionId = id;
  } finally {
    console.info = original;
  }
  const lines = infos.filter((line) => line.includes("code_push_decision"));
  assert.equal(lines.length, 1);
  const decision: JsonObject = JSON.parse(lines[0] ?? "");
  assert.deepEqual(decision, { event: "code_push_decision", sessionId, outcome: "done", result: "sent" });
});

test("a core error logs the push decision as failed without the secret", async () => {
  const infos: Array<string> = [];
  const original = console.info;
  console.info = (line: string) => { infos.push(String(line)); };
  try {
    await run("go [[publish]]", { status: 500 });
  } finally {
    console.info = original;
  }
  const lines = infos.filter((line) => line.includes("code_push_decision"));
  assert.equal(lines.length, 1);
  const decision: JsonObject = JSON.parse(lines[0] ?? "");
  assert.equal(decision.result, "failed");
  assert.equal("beatAgeMs" in decision, false);
  assert.equal("watchers" in decision, false);
  assert.equal(lines.some((line) => line.includes("s3cret")), false);
});

test("a push is sent while a stream is open", async () => {
  const { sent } = await run("go [[publish]] [[gate]]", { stream: true });
  assert.equal(sent.length, 1);
});

test("a client that cancelled its stream is not counted: the stop still pushes", async () => {
  const { sent } = await run("[[stop]] [[gate]]", { drop: "cancel" });
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["stopped"]);
});

test("a client whose request aborted is not counted", async () => {
  const { sent } = await run("[[action]] [[gate]]", { drop: "abort" });
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["action"]);
});

test("a listener whose write fails is dropped by the probe, so the push goes out", async () => {
  const { sent } = await run("go [[publish]] [[gate]]", { drop: "broken" });
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["done"]);
});

test("a stream nobody reads for over 15 s is dropped, so the push goes out", async () => {
  const { sent } = await run("[[action]] [[publish]] [[gate]]", { drop: "stalled" });
  // The two pushes go out at the same time, in either order.
  assert.deepEqual(new Set(bodies(sent).map((body) => body.outcome)), new Set(["action", "done"]));
  assert.equal(sent.length, 2);
});

test("a reader that drained a full queue is not dropped by an old stall", async () => {
  const { sent } = await run("[[action]] [[publish]] [[gate]]", { drop: "drained" });
  // The two pushes go out at the same time, in either order.
  assert.deepEqual(new Set(bodies(sent).map((body) => body.outcome)), new Set(["action", "done"]));
  assert.equal(sent.length, 2);
});

test("a reader that stops pulling is dropped by the keepalive after a quiet stretch", async (t) => {
  const { sent, live } = await quiet(t, { pull: false, seconds: 25, watchIntervals: true });
  assert.equal(live, 0);
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["done"]);
});

test("a reader that keeps pulling through a quiet stretch stays connected", async (t) => {
  const { sent, live } = await quiet(t, { pull: true, seconds: 60, watchIntervals: true });
  assert.equal(live, 1);
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["done"]);
});

test("stop clears the keepalive interval", async (t) => {
  const { live, active } = await quiet(t, { pull: true, seconds: 0, watchIntervals: true });
  assert.equal(live, 1);
  assert.equal(active(), 0);
});

test("a stalled stream closes itself when the run ends with no push", async (t) => {
  const { sent } = await quiet(t, {
    pull: false,
    seconds: 25,
    publish: false,
    watchIntervals: true,
    inspect: async ({ reader, runtime, id, active }) => {
      // The keepalive closes a gone reader on its own: no done, no push, no probe.
      assert.equal(active(), 0);
      assert.equal(runtime["hub"]["listeners"].get(id)?.size ?? 0, 0);
      let done = false;
      for (let i = 0; i < 10; i += 1) {
        const chunk = await reader.read();
        if (chunk.done) { done = true; break; }
      }
      assert.equal(done, true);
    },
  });
  assert.deepEqual(sent, []);
});
