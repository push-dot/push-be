import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../src/http.ts";
import type { CodeEvent } from "../src/types.ts";
import type { AgentRunner, RunInput, RunOutcome, RunnerEvent } from "../src/runner.ts";
import { resolveEnabled } from "../src/plugins.ts";
import { SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const AT = "2026-12-12T00:00:00.000Z";
const ACTION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** Ends each way by a tag in the prompt. `[[gate]]` holds the end until `open()` is called. */
class Scripted implements AgentRunner {
  open: () => void = () => undefined;
  /** Called between a pending action and the end, so a test can move its clock. */
  tick: () => void | Promise<void> = () => undefined;
  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>): Promise<RunOutcome> {
    const has = (tag: string): boolean => input.prompt.includes(tag);
    if (has("[[gate]]")) {await new Promise<void>((resolve) => { this.open = resolve; });}
    if (has("[[throw]]")) {throw new Error("boom");}
    if (has("[[fail]]")) {await emit({ kind: "error", payload: { code: "AGENT_FAILED" } }); return "failed";}
    if (has("[[stop]]")) {return "cancelled";}
    if (has("[[action]]")) {
      await emit({ kind: "action_pending", payload: { actionId: ACTION, actionType: "merge" } });
      await this.tick();
    }
    await emit({ kind: "done", payload: has("[[publish]]") ? { summary: "ok", publishId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } : { summary: "ok" } });
    return "completed";
  }
}

type Sent = { path: string; user: string; body: JsonObject };

/** How a streaming client goes away before the run ends: cancels its body, aborts its request, or its stream breaks with no event to notice. */
type Drop = "cancel" | "abort" | "broken" | "stalled" | "drained";

class BrokenStream extends MemoryStore {
  override async eventsAfter(): Promise<Array<CodeEvent>> { throw new Error("replay failed"); }
}

async function run(prompt: string, options: { status?: number; stream?: boolean; drop?: Drop } = {}) {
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
  for (let seen = 0; seen < tasks.length;) {
    seen = tasks.length;
    await Promise.allSettled(tasks);
  }
  return { sent, id, store };
}

const bodies = (sent: Array<Sent>) => sent.map((item) => item.body);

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

test("no push while the app has a stream open on the session", async () => {
  const { sent } = await run("go [[publish]] [[gate]]", { stream: true });
  assert.deepEqual(sent, []);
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
  assert.deepEqual(bodies(sent).map((body) => body.outcome), ["done"]);
});

test("a reader that drained a full queue is not dropped by an old stall", async () => {
  const { sent } = await run("[[action]] [[publish]] [[gate]]", { drop: "drained" });
  assert.deepEqual(sent, []);
});
