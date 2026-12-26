import { MemoryBucket } from "./memory-bucket.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Action } from "../src/actions.ts";
import { HttpError } from "../src/http.ts";
import type { AgentRunner, RunInput, RunnerEvent } from "../src/runner.ts";
import { pluginSnapshot } from "../src/runner.ts";
import { MockRunner } from "./mock-runner.ts";
import { SessionRuntime } from "../src/session.ts";
import { capsOf } from "../src/session-values.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEvent, Session } from "../src/types.ts";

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
    id, ownerUserId: userId, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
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
  // Fixed ack and completion ending, each on its own paragraph: no "요청 텍스트반영했어요." run-on.
  assert.equal(messages[1]?.body, "요청을 반영하고 있어요.\n\n반영했어요.");
});

test("the mock reply does not quote a long request", async () => {
  const store = new MemoryStore();
  const rt = runtime(store, new MockRunner());
  const id = await sessionId(store);
  const longRequest = "미리캔버스 포트폴리오를 Next.js와 TypeScript로 다시 만들고 싶어요. ".repeat(3).trim();
  assert.ok(longRequest.length > 80);
  await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: longRequest })));
  const answer = (await store.listMessages(id))[1]?.body ?? "";
  assert.equal(answer, "요청을 반영하고 있어요.\n\n반영했어요.");
  assert.equal(answer.includes(longRequest.slice(0, 80)), false);
});

test("installed skills are injected and a disabled Push App is not", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = runtime(store, mock);
  const id = await sessionId(store);
  await store.insertInstall({
    userId: USER, pluginId: "pstack", enabled: true, version: "1", config: {}, grantedPermissions: ["agents", "commands", "rules"], at: AT,
  });
  await store.insertInstall({
    userId: USER, pluginId: "push-app", enabled: false, version: "1", config: {}, grantedPermissions: ["tools:push-app"], at: AT,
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
  assert.equal(cancelled.status, 202);
  const cancelBody: { data: { status: string; outcome: string | null; endedAt: string | null } } = await cancelled.json();
  assert.equal(cancelBody.data.status, "idle");
  assert.equal(cancelBody.data.outcome, "cancelled");
  assert.equal(cancelBody.data.endedAt, AT);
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

class PauseStore extends MemoryStore {
  paused = 0;
  private readonly waiting: Array<() => void> = [];

  release(): void {
    this.waiting.shift()?.();
  }

  blocked(): number {
    return this.waiting.length;
  }

  override async getSession(id: string): Promise<Session | null> {
    if (this.paused > 0) {
      this.paused -= 1;
      await new Promise<void>((resolve) => { this.waiting.push(resolve); });
    }
    return super.getSession(id);
  }
}

class HoldingStore extends MemoryStore {
  hold = false;
  reading = false;
  private releaseRead: () => void = noop;

  arm(): void {
    this.hold = true;
    this.reading = false;
    this.releaseRead = noop;
  }

  release(): void {
    this.releaseRead();
  }

  override async eventsAfter(sessionId: string, seq: number): Promise<Array<CodeEvent>> {
    const snap = await super.eventsAfter(sessionId, seq);
    if (!this.hold) {return snap;}
    this.hold = false;
    this.reading = true;
    await new Promise<void>((resolve) => { this.releaseRead = resolve; });
    return snap;
  }
}

test("two overlapping messages start one run and allocate distinct event seqs", async () => {
  const store = new PauseStore();
  store.paused = 1;
  let runs = 0;
  const runner: AgentRunner = {
    async run(_input, emit) {
      runs += 1;
      await emit({ kind: "token", payload: { text: "once" } });
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const first = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "one" }));
  const second = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "two" }));
  for (let i = 0; i < 50 && store.blocked() < 1; i += 1) {await sleep(0);}
  store.release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((res) => res.status).sort((a, b) => a - b), [200, 409]);
  for (const res of results) {
    if (res.status === 200) {await textOf(res);}
    else {await res.text();}
  }
  assert.equal(runs, 1);
  const seqs = (await store.eventsAfter(id, 0)).map((event) => event.seq);
  assert.deepEqual(seqs, seqs.map((_seq, index) => index + 1));
});

test("message, cancel, approve and a second message at once never run the runner twice", async () => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const store = new MemoryStore();
    const runner = new MockRunner();
    let release: () => void = noop;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const held: AgentRunner = {
      async run(input, emit, signal) {
        started = true;
        return runner.run(input, async (event) => {
          await gate;
          await emit(event);
        }, signal);
      },
    };
    const rt = new SessionRuntime(store, held, () => new Date(AT), {
      ...tools,
      secret: "code-api-test-secret",
      binding: {
        fetch: async () => Response.json(
          { data: { url: "https://github.com/push/app/issues/13", number: 13, as: "app" } },
          { status: 201 },
        ),
      },
    });
    const id = await sessionId(store);
    const action: Action = {
      id: crypto.randomUUID(), sessionId: id, type: "issue", status: "PENDING", repo: "push/app",
      target: { kind: "repo", number: null, url: null }, title: "Flaky test", body: "Seen twice.",
      merge: null, result: null, actedAs: null, error: null, idempotencyKey: null, createdAt: AT, decidedAt: null,
    };
    await store.insertAction(action);
    const first = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "[[wait]]" }));
    assert.equal((await first).status, 200);
    for (let i = 0; i < 100 && !started; i += 1) { await sleep(1); }
    assert.equal(started, true);
    const cancelled = call(rt, "/cancel", "POST", USER, id);
    const approved = call(rt, "/actions/approve", "POST", USER, id, JSON.stringify({ actionId: action.id, idempotencyKey: `k-${attempt}` }));
    const second = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "second" }));
    const all = Promise.all([first, cancelled, approved, second]);
    for (let i = 0; i < 100 && (await store.eventsAfter(id, 0)).every((event) => event.kind !== "cancelled"); i += 1) {
      await sleep(1);
    }
    await Promise.all([approved, second]);
    release();
    const responses = await all;
    const bodies = await Promise.all(responses.map((res) => textOf(res)));
    assert.equal(runner.maxActive, 1);
    assert.equal(runner.seen.length, 1);
    responses.forEach((res, index) => {
      assert.ok([200, 202, 409].includes(res.status), `unexpected status ${res.status}`);
      if (res.status === 409) {
        const body: { error?: { code?: string } } = JSON.parse(bodies[index] ?? "");
        assert.equal(body.error?.code, "SESSION_BUSY");
      }
    });
    const events = await store.eventsAfter(id, 0);
    assert.ok(events.filter((event) => event.kind === "cancelled").length <= 1);
  }
});

test("reconnect keeps events that arrive while the replay read is in flight", async () => {
  const store = new HoldingStore();
  let releaseRun: () => void = noop;
  const gate = new Promise<void>((resolve) => { releaseRun = resolve; });
  const runner: AgentRunner = {
    async run(_input, emit) {
      await emit({ kind: "status", payload: { phase: "one" } });
      await emit({ kind: "token", payload: { text: "two" } });
      await gate;
      await emit({ kind: "token", payload: { text: "three" } });
      await emit({ kind: "done", payload: { summary: "done" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const opened = call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "keep going" }));
  for (let i = 0; i < 50 && (await store.eventsAfter(id, 0)).length < 2; i += 1) {await sleep(5);}
  store.arm();
  const active = call(rt, "/active", "GET", USER, id, undefined, "0");
  const followed = textOf(await active);
  for (let i = 0; i < 50 && !store.reading; i += 1) {await sleep(5);}
  assert.equal(store.reading, true);
  releaseRun();
  for (let i = 0; i < 50 && (await store.eventsAfter(id, 0)).length < 4; i += 1) {await sleep(5);}
  store.release();
  const body = await followed;
  const one = body.indexOf("id: 1\n");
  const two = body.indexOf("id: 2\n");
  const three = body.indexOf("id: 3\n");
  const four = body.indexOf("id: 4\n");
  assert.ok(one >= 0 && one < two && two < three && three < four);
  assert.match(body, /"phase":"one"/);
  assert.match(body, /"text":"two"/);
  assert.match(body, /"text":"three"/);
  assert.match(body, /"summary":"done"/);
  await textOf(await opened);
});

test("cancel with no in-memory run leaves the session idle and a later message runs", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = runtime(store, mock);
  const id = await sessionId(store);
  await store.setStatus(id, "running", AT);
  const cancelled = await call(rt, "/cancel", "POST", USER, id);
  assert.equal(cancelled.status, 202);
  const body: { data: { status: string; outcome: string | null; endedAt: string | null } } = await cancelled.json();
  assert.equal(body.data.status, "idle");
  assert.equal(body.data.outcome, "cancelled");
  assert.equal(body.data.endedAt, AT);
  assert.equal((await store.eventsAfter(id, 0)).at(-1)?.kind, "cancelled");
  const next = await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "continue" }));
  assert.equal(next.status, 200);
  await textOf(next);
  assert.equal(mock.seen.length, 1);
  assert.equal((await store.getSession(id))?.status, "completed");
});

test("an AbortError is stored as cancelled and the mock stops between emits", async () => {
  const store = new MemoryStore();
  const runner: AgentRunner = {
    async run() {
      throw new DOMException("The operation was aborted", "AbortError");
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "stop" })));
  assert.match(body, /"type":"cancelled"/);
  assert.doesNotMatch(body, /"type":"error"/);
  assert.equal((await store.getSession(id))?.status, "idle");

  const mock = new MockRunner();
  const ac = new AbortController();
  const kinds: Array<string> = [];
  const outcome = await mock.run(
    { sessionId: id, userId: USER, prompt: "hello", model: null, plugins: [], repoFullName: null, prUrl: null },
    async (event) => {
      kinds.push(event.kind);
      if (event.kind === "token") {ac.abort();}
    },
    ac.signal,
  );
  assert.equal(outcome, "cancelled");
  assert.equal(kinds.includes("tool"), false);
  assert.equal(kinds.includes("diff"), false);
  assert.equal(kinds.includes("done"), false);
});

test("a thrown run stores a fixed error code and not the exception text", async () => {
  const store = new MemoryStore();
  const runner: AgentRunner = {
    async run() {
      throw new Error("SELECT secret FROM users WHERE token = 'abc'");
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "boom" })));
  assert.match(body, /RUN_FAILED/);
  assert.doesNotMatch(body, /secret/);
  const events = await store.eventsAfter(id, 0);
  assert.deepEqual(events.at(-1)?.payload, { code: "RUN_FAILED" });
  assert.equal((await store.getSession(id))?.status, "failed");
});

test("the mock [[throw]] trigger stores RUN_FAILED without the exception text", async () => {
  const store = new MemoryStore();
  const rt = runtime(store, new MockRunner());
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "please [[throw]]" })));
  assert.match(body, /RUN_FAILED/);
  assert.doesNotMatch(body, /SELECT secret/);
  assert.doesNotMatch(body, /exploded/);
  const events = await store.eventsAfter(id, 0);
  assert.deepEqual(events.at(-1)?.payload, { code: "RUN_FAILED" });
  assert.equal((await store.getSession(id))?.status, "failed");
});

test("a later message stream starts after the previous run", async () => {
  const store = new MemoryStore();
  const rt = runtime(store, new MockRunner());
  const id = await sessionId(store);
  await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "first run" })));
  await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "second run" })));
  const previous = await store.maxEventSeq(id);
  assert.ok(previous > 0);
  const third = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "third run" })));
  const seqs = [...third.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
  assert.ok(seqs.length > 0);
  assert.ok((seqs[0] ?? 0) > previous);
  assert.equal(seqs.some((seq) => seq <= previous), false);
  assert.match(third, /요청을 반영하고 있어요\./);
  assert.doesNotMatch(third, /first run/);
});

test("a risky Push App write is not sent without approval", async () => {
  const store = new MemoryStore();
  let calls = 0;
  const toolEnv: ToolEnv = {
    secret: "internal-secret",
    origin: "https://gateway.example",
    fetchImpl: async () => {
      calls += 1;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
    nowMs: () => Date.parse(AT),
  };
  const runner: AgentRunner = {
    async run(input, emit) {
      const code = await input.callTool?.("follow_user", { user_id: USER }).then(
        () => "",
        (error: unknown) => (error instanceof HttpError ? error.code : "other"),
      );
      await emit({ kind: "tool", payload: { name: "follow_user", code: code ?? "" } });
      await emit({ kind: "done", payload: { summary: "held" } });
      return "completed";
    },
  };
  const rt = new SessionRuntime(store, runner, () => new Date(AT), toolEnv);
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "follow them" })));
  assert.equal(calls, 0);
  assert.match(body, /APPROVAL_REQUIRED/);
  assert.equal((await store.getSession(id))?.status, "completed");
});

test("cancel after done, failed, or waiting_input is 200, changes nothing, and writes no cancelled event", async () => {
  const cases: Array<{
    event: { kind: "done" | "error" | "status"; payload: { summary?: string; message?: string; phase?: string } };
    outcome: "completed" | "failed" | "waiting_input";
    status: string;
    lastOutcome: "succeeded" | "failed" | "interrupted";
  }> = [
    { event: { kind: "done", payload: { summary: "finished" } }, outcome: "completed", status: "completed", lastOutcome: "succeeded" },
    { event: { kind: "error", payload: { message: "mock failure" } }, outcome: "failed", status: "failed", lastOutcome: "failed" },
    { event: { kind: "status", payload: { phase: "waiting_input" } }, outcome: "waiting_input", status: "waiting_input", lastOutcome: "interrupted" },
  ];
  for (const item of cases) {
    const store = new MemoryStore();
    let release = noop;
    let ready = noop;
    const opened = new Promise<void>((resolve) => { ready = resolve; });
    const runner: AgentRunner = {
      async run(_input, emit) {
        await emit(item.event);
        ready();
        await new Promise<void>((resolve) => { release = resolve; });
        return item.outcome;
      },
    };
    const rt = runtime(store, runner);
    const id = await sessionId(store);
    const streamed = textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "finish" })));
    await opened;
    const cancelled = await call(rt, "/cancel", "POST", USER, id);
    assert.equal(cancelled.status, 200);
    const body: { data: { id: string; status: string; outcome: string | null; endedAt: string | null } } = await cancelled.json();
    assert.deepEqual(body.data, { id, status: "running", outcome: null, endedAt: null });
    assert.equal((await store.eventsAfter(id, 0)).some((event) => event.kind === "cancelled"), false);
    assert.equal((await store.getSession(id))?.status, "running");
    release();
    await streamed;
    const events = await store.eventsAfter(id, 0);
    assert.equal(events.some((event) => event.kind === "cancelled"), false);
    assert.equal(events.at(-1)?.kind, item.event.kind);
    const settled = await call(rt, "/cancel", "POST", USER, id);
    assert.equal(settled.status, 200);
    const after: { data: { id: string; status: string; outcome: string | null; endedAt: string | null } } = await settled.json();
    assert.deepEqual(after.data, { id, status: item.status, outcome: item.lastOutcome, endedAt: AT });
    const saved = await store.getSession(id);
    assert.equal(saved?.status, item.status);
    assert.equal(saved?.outcome, item.lastOutcome);
    assert.equal(saved?.endedAt, AT);
  }
});

test("once cancelled is stored, a later done or token is not appended", async () => {
  const store = new MemoryStore();
  let ready = noop;
  const opened = new Promise<void>((resolve) => { ready = resolve; });
  const runner: AgentRunner = {
    async run(_input, emit, signal) {
      await emit({ kind: "token", payload: { text: "partial" } });
      ready();
      await new Promise<void>((resolve) => {
        if (signal.aborted) {resolve();}
        else {signal.addEventListener("abort", () => { resolve(); }, { once: true });}
      });
      await emit({ kind: "token", payload: { text: "after" } });
      await emit({ kind: "done", payload: { summary: "late" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const streamed = textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "stop late" })));
  await opened;
  const cancelled = await call(rt, "/cancel", "POST", USER, id);
  assert.equal(cancelled.status, 202);
  const body: { data: { status: string; outcome: string | null; endedAt: string | null } } = await cancelled.json();
  assert.equal(body.data.status, "idle");
  assert.equal(body.data.outcome, "cancelled");
  assert.equal(body.data.endedAt, AT);
  await streamed;
  const again = await call(rt, "/cancel", "POST", USER, id);
  assert.equal(again.status, 200);
  const second: { data: { status: string; outcome: string | null; endedAt: string | null } } = await again.json();
  assert.deepEqual(second.data, body.data);
  const events = await store.eventsAfter(id, 0);
  const texts = events.filter((event) => event.kind === "token").map((event) => event.payload.text);
  assert.deepEqual(texts, ["partial"]);
  assert.equal(events.some((event) => event.kind === "done"), false);
  assert.equal(events.filter((event) => event.kind === "cancelled").length, 1);
  assert.equal(events.at(-1)?.kind, "cancelled");
  const saved = await store.getSession(id);
  assert.equal(saved?.status, "idle");
  assert.equal(saved?.outcome, "cancelled");
  assert.equal(saved?.endedAt, AT);
});

test("a new run clears the last outcome while it is running", async () => {
  const store = new MemoryStore();
  const first = runtime(store, new MockRunner());
  const id = await sessionId(store);
  await textOf(await call(first, "/message", "POST", USER, id, JSON.stringify({ text: "first" })));
  const finished = await store.getSession(id);
  assert.equal(finished?.status, "completed");
  assert.equal(finished?.outcome, "succeeded");
  assert.equal(finished?.endedAt, AT);

  const held = gateRunner();
  const second = runtime(store, held.runner);
  const streamed = textOf(await call(second, "/message", "POST", USER, id, JSON.stringify({ text: "second" })));
  for (let i = 0; i < 50 && (await store.getSession(id))?.status !== "running"; i += 1) {await sleep(5);}
  const running = await store.getSession(id);
  assert.equal(running?.status, "running");
  assert.equal(running?.outcome, null);
  assert.equal(running?.endedAt, null);
  held.release();
  await streamed;
});

test("run caps: a user's third run and a run past the service cap answer 429 CODE_BUSY", async () => {
  const store = new MemoryStore();
  const held = gateRunner();
  const rt = new SessionRuntime(store, held.runner, () => new Date(AT), tools, undefined, undefined, { perUser: 2, total: 3 });
  const first = await sessionId(store);
  const second = await sessionId(store);
  const third = await sessionId(store);
  assert.equal((await call(rt, "/start", "POST", USER, first, JSON.stringify({ text: "one" }))).status, 202);
  assert.equal((await call(rt, "/start", "POST", USER, second, JSON.stringify({ text: "two" }))).status, 202);
  const mine = await call(rt, "/start", "POST", USER, third, JSON.stringify({ text: "three" }));
  assert.equal(mine.status, 429);
  const mineBody: { error: { code: string; details: { scope: string; limit: number } } } = await mine.json();
  assert.equal(mineBody.error.code, "CODE_BUSY");
  assert.deepEqual(mineBody.error.details, { scope: "user", limit: 2 });
  assert.equal((await store.getSession(third))?.status, "idle");
  assert.equal((await store.listMessages(third)).length, 0);
  const other = "22222222-2222-4222-8222-222222222222";
  const theirs = await sessionId(store, other);
  assert.equal((await call(rt, "/start", "POST", other, theirs, JSON.stringify({ text: "x" }))).status, 202);
  const late = await sessionId(store, "33333333-3333-4333-8333-333333333333");
  const full = await call(rt, "/start", "POST", "33333333-3333-4333-8333-333333333333", late, JSON.stringify({ text: "y" }));
  assert.equal(full.status, 429);
  const fullBody: { error: { details: unknown } } = await full.json();
  assert.deepEqual(fullBody.error.details, { scope: "service", limit: 3 });
  held.release();
});

test("run caps: two runtimes share one store's slots, so the service cap holds across isolates", async () => {
  const store = new MemoryStore();
  const held = gateRunner();
  const tasks: Array<Promise<unknown>> = [];
  const caps = { perUser: 5, total: 2 };
  const left = new SessionRuntime(store, held.runner, () => new Date(AT), tools, (task) => { tasks.push(task); }, undefined, caps);
  const right = new SessionRuntime(store, held.runner, () => new Date(AT), tools, (task) => { tasks.push(task); }, undefined, caps);
  const ids = await Promise.all([sessionId(store), sessionId(store), sessionId(store), sessionId(store)]);
  const responses = await Promise.all(ids.map((id, index) =>
    call(index % 2 === 0 ? left : right, "/start", "POST", USER, id, JSON.stringify({ text: `run ${index}` }))));
  assert.deepEqual(responses.map((res) => res.status).sort((a, b) => a - b), [202, 202, 429, 429]);
  const busy = responses.find((res) => res.status === 429);
  const body: { error: { code: string; details: unknown } } | null = await busy?.json() ?? null;
  assert.equal(body?.error.code, "CODE_BUSY");
  assert.deepEqual(body?.error.details, { scope: "service", limit: 2 });
  held.release();
  await Promise.all(tasks);
  const again = await sessionId(store);
  assert.equal((await call(left, "/start", "POST", USER, again, JSON.stringify({ text: "after" }))).status, 202);
  await Promise.all(tasks);
});

test("run caps: a run that throws inside the runner still releases its slots", async () => {
  const store = new MemoryStore();
  const tasks: Array<Promise<unknown>> = [];
  const runner: AgentRunner = {
    async run() { throw new Error("runner exploded"); },
  };
  const rt = new SessionRuntime(store, runner, () => new Date(AT), tools, (task) => { tasks.push(task); }, undefined, { perUser: 1, total: 1 });
  const first = await sessionId(store);
  assert.equal((await call(rt, "/start", "POST", USER, first, JSON.stringify({ text: "one" }))).status, 202);
  await Promise.all(tasks);
  assert.equal((await store.getSession(first))?.status, "failed");
  const second = await sessionId(store);
  assert.equal((await call(rt, "/start", "POST", USER, second, JSON.stringify({ text: "two" }))).status, 202);
  await Promise.all(tasks);
});

test("run caps: a slot store that cannot count answers 503 TEMPORARILY_UNAVAILABLE", async () => {
  const store = new MemoryStore();
  store.acquireRunSlots = () => Promise.reject(new Error("db down"));
  const rt = runtime(store, new MockRunner());
  const id = await sessionId(store);
  const res = await call(rt, "/start", "POST", USER, id, JSON.stringify({ text: "one" }));
  assert.equal(res.status, 503);
  const body: { error: { code: string; details: unknown } } = await res.json();
  assert.equal(body.error.code, "TEMPORARILY_UNAVAILABLE");
  assert.deepEqual(body.error.details, { retryAfterSec: 5 });
  assert.equal((await store.getSession(id))?.status, "idle");
});

test("run caps: a session left running past the run window does not count", async () => {
  const store = new MemoryStore();
  const stale = await sessionId(store);
  await store.setStatus(stale, "running", "2026-12-11T22:00:00.000Z");
  assert.deepEqual(await store.runningCounts(USER, "2026-12-11T23:15:00.000Z"), { mine: 0, total: 0 });
  assert.deepEqual(await store.runningCounts(USER, "2026-12-11T21:00:00.000Z"), { mine: 1, total: 1 });
});

test("run caps come from the env, falling back to 2 per user and 25 in all", () => {
  assert.deepEqual(capsOf({}), { perUser: 2, total: 25 });
  assert.deepEqual(capsOf({ CODE_MAX_RUNS_PER_USER: "3", CODE_MAX_RUNS_TOTAL: "40" }), { perUser: 3, total: 40 });
  assert.deepEqual(capsOf({ CODE_MAX_RUNS_PER_USER: "0", CODE_MAX_RUNS_TOTAL: "x" }), { perUser: 2, total: 25 });
});

test("a repository session gets a checkpoint store when the bucket is bound, a scratch session does not", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = new SessionRuntime(store, mock, () => new Date(AT), tools, undefined, new MemoryBucket());
  const scratch = await sessionId(store);
  const repo = crypto.randomUUID();
  await store.insertSession({
    id: repo, ownerUserId: USER, title: "Code", repoFullName: "ada/app", conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  await textOf(await call(rt, "/message", "POST", USER, scratch, JSON.stringify({ text: "a" })));
  await textOf(await call(rt, "/message", "POST", USER, repo, JSON.stringify({ text: "b" })));
  assert.equal(mock.seen[0]?.checkpoint, undefined);
  assert.equal(typeof mock.seen[1]?.checkpoint?.get, "function");
});

test("a run's stored events are capped: big events cut, one note after 4 MiB, done still delivered", async () => {
  const store = new MemoryStore();
  const runner: AgentRunner = {
    async run(_input, emit) {
      for (let i = 0; i < 70; i += 1) {await emit({ kind: "tool", payload: { name: "bash", output: "o".repeat(100_000) } });}
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "go" })));
  const events = await store.eventsAfter(id, 0);
  const tools = events.filter((event) => event.kind === "tool");
  assert.ok(tools.length > 0 && tools.length < 70);
  assert.equal(tools[0]?.payload.truncated, true);
  assert.equal(events.filter((event) => event.payload.phase === "output_truncated").length, 1);
  assert.equal(events.at(-1)?.kind, "done");
});

test("tokens after the run cap are stored, streamed and saved in full", async () => {
  const store = new MemoryStore();
  const parts = Array.from({ length: 5 }, (_, i) => `답변 ${i} ${"가".repeat(2000)}\n`);
  const runner: AgentRunner = {
    async run(_input, emit) {
      for (let i = 0; i < 70; i += 1) {await emit({ kind: "tool", payload: { name: "bash", output: "o".repeat(100_000) } });}
      for (const text of parts) {await emit({ kind: "token", payload: { text } });}
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const body = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "go" })));
  assert.match(body, /output_truncated/);
  assert.match(body, /답변 4 /);
  const events = await store.eventsAfter(id, 0);
  assert.equal(events.filter((event) => event.kind === "token").length, 5);
  const messages = await store.listMessages(id);
  assert.equal(messages[1]?.body, parts.join(""));
});

const TOOL: RunnerEvent = { kind: "tool", payload: { name: "bash", status: "completed", input: {} } };
const say = (text: string): RunnerEvent => ({ kind: "token", payload: { text } });

/** One run per script. Each time the streamed, the stored and the saved text must be the same characters. */
async function answersOf(...scripts: Array<Array<RunnerEvent>>): Promise<Array<Array<string>>> {
  const store = new MemoryStore();
  const left = [...scripts];
  const runner: AgentRunner = {
    async run(_input, emit) {
      for (const event of left.shift() ?? []) {await emit(event);}
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = runtime(store, runner);
  const id = await sessionId(store);
  const answers: Array<Array<string>> = [];
  for (const [index] of scripts.entries()) {
    const before = await store.maxEventSeq(id);
    const stream = await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: `run ${index}` })));
    const tokens = (await store.eventsAfter(id, before)).filter((event) => event.kind === "token");
    const texts = tokens.map((event) => String(event.payload.text));
    for (const text of texts) {assert.ok(stream.includes(`"text":${JSON.stringify(text)}`), `not streamed: ${JSON.stringify(text)}`);}
    assert.equal((await store.listMessages(id)).at(-1)?.body, texts.join(""));
    answers.push(texts);
  }
  return answers;
}

test("a text after a tool call starts a new paragraph in the stream, the stored event and the saved message", async () => {
  assert.deepEqual(await answersOf([say("하나."), TOOL, say("둘.")]), [["하나.", "\n\n둘."]]);
  assert.deepEqual(await answersOf([say("하나."), TOOL, TOOL, say("둘.")]), [["하나.", "\n\n둘."]]);
  assert.deepEqual(await answersOf([say("하나."), TOOL, say("둘."), TOOL, say("셋.")]), [["하나.", "\n\n둘.", "\n\n셋."]]);
});

test("no break before the first text of a run, also in the second run of a session", async () => {
  assert.deepEqual(await answersOf([TOOL, say("하나.")]), [["하나."]]);
  assert.deepEqual(
    await answersOf([say("하나."), TOOL, say("둘."), TOOL], [say("셋."), TOOL, say("넷.")], [TOOL, say("다섯.")]),
    [["하나.", "\n\n둘."], ["셋.", "\n\n넷."], ["다섯."]],
  );
});

test("texts without a tool call between them stay joined as they are", async () => {
  assert.deepEqual(await answersOf([say("하"), say("나."), TOOL, say("둘"), say(".")]), [["하", "나.", "\n\n둘", "."]]);
});

test("line breaks that are already there count toward the two", async () => {
  assert.deepEqual(await answersOf([say("하나.\n\n"), TOOL, say("둘.")]), [["하나.\n\n", "둘."]]);
  assert.deepEqual(await answersOf([say("하나."), TOOL, say("\n\n둘.")]), [["하나.", "\n\n둘."]]);
  assert.deepEqual(await answersOf([say("하나.\n"), TOOL, say("둘.")]), [["하나.\n", "\n둘."]]);
  assert.deepEqual(await answersOf([say("하나.\n"), TOOL, say("\n둘.")]), [["하나.\n", "\n둘."]]);
});

test("a diff that cannot be removed after its row was not written is named in the log", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const store = new MemoryStore();
  store.putPublish = () => Promise.reject(new Error("row not written"));
  const bucket = new MemoryBucket();
  bucket.delete = () => Promise.reject(new Error("bucket down"));
  const runner: AgentRunner = {
    async run(input, emit) {
      await assert.rejects(async () => input.savePublish?.({
        runId: crypto.randomUUID(), repo: "ada/app", branch: "b", baseBranch: "main", commitSha: "0".repeat(40), title: "t",
        summary: "s", files: [], diff: "", diffTruncated: false, bundle: new Uint8Array([1]),
      }), /row not written/);
      await emit({ kind: "done", payload: { summary: "ok" } });
      return "completed";
    },
  };
  const rt = new SessionRuntime(store, runner, () => new Date(AT), tools, undefined, bucket);
  const repo = crypto.randomUUID();
  await store.insertSession({
    id: repo, ownerUserId: USER, title: "Code", repoFullName: "ada/app", conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  await textOf(await call(rt, "/message", "POST", USER, repo, JSON.stringify({ text: "a" })));
  assert.ok(logged.mock.calls.some((one) => String(one.arguments[0]).startsWith("diff of a failed publish not removed: Error")));
  // The object left without a row is on the purge queue.
  assert.equal((await store.pendingPurges(10, "9999")).filter((key) => key.startsWith(`publishes/${USER}/${repo}/`)).length, 1);
});

test("a message sent again with its key starts no second run and answers that run", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const rt = runtime(store, mock);
  const id = await sessionId(store);
  const sent = JSON.stringify({ text: "add a handler", idempotencyKey: "key-1" });
  await textOf(await call(rt, "/message", "POST", USER, id, sent));
  const again = await textOf(await call(rt, "/message", "POST", USER, id, sent));
  assert.match(again, /"type":"done"/);
  assert.equal(mock.seen.length, 1);
  assert.equal((await store.listMessages(id)).filter((message) => message.role === "user").length, 1);
  await textOf(await call(rt, "/message", "POST", USER, id, JSON.stringify({ text: "add a handler", idempotencyKey: "key-2" })));
  assert.equal(mock.seen.length, 2);
});
