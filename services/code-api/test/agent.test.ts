import assert from "node:assert/strict";
import { test } from "node:test";

import { ContainerRunner, OPENROUTER_MODEL, branchOf, diffEvents, opencodeConfig, parseAgentLine, pluginFiles, redactor } from "../src/agent.ts";
import type { CoreRuns, PullRequestDraft, RunUsage } from "../src/core-runs.ts";
import { HttpError, isJsonObject } from "../src/http.ts";
import type { JsonObject } from "../src/http.ts";
import { allowedModels } from "../src/models.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";
import type { RunInput, RunnerEvent } from "../src/runner.ts";
import { linesOf } from "../src/sandbox.ts";
import { SessionRuntime } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";
import type { ExecOptions, Sandbox, SandboxProcess } from "../src/sandbox.ts";

const SESSION = "0f3c2a1b-1111-4222-8333-444455556666";
const USER = "12345678-1234-4678-9234-567812345678";
const OR_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const GH_TOKEN = "ghs_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

const line = (value: unknown): string => JSON.stringify(value);
const text = (value: string): string => line({ type: "text", sessionID: "ses_1", part: { type: "text", text: value, time: { start: 1, end: 2 } } });
const step = (input: number, output: number, extra: { reasoning?: number; read?: number; write?: number } = {}): string =>
  line({ type: "step_finish", sessionID: "ses_1", part: { type: "step-finish", cost: 0, tokens: { input, output, reasoning: extra.reasoning ?? 0, cache: { read: extra.read ?? 0, write: extra.write ?? 0 } } } });
const tool = (name: string, input: JsonObject): string =>
  line({ type: "tool_use", sessionID: "ses_1", part: { type: "tool", tool: name, callID: "c1", state: { status: "completed", input, output: "file body", title: `${name} done`, metadata: {}, time: { start: 1, end: 2 } } } });

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1..2 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1 +1 @@",
  "-old",
  "+new",
];

interface Exec { argv: Array<string>; options: ExecOptions }

const finished = (lines: Array<string>, code = 0): SandboxProcess => ({
  lines: (async function* () { yield* lines; })(),
  exitCode: Promise.resolve(code),
  kill: () => undefined,
});

const ignoreExit = (_code: number): void => undefined;

/** An agent that reports a little usage, then waits until it is stopped. */
const hang = (): FakeSandbox => new FakeSandbox(async function* (signal) {
  yield step(5, 5);
  await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
});

const plugin = (id: string, parts: Array<{ path: string; body: string }>): ResolvedPlugin => ({
  id, name: id, kind: "skill", version: "1", config: {}, requirements: [],
  bundle: { repository: "r", commit: "c", version: "1", license: "MIT", parts: parts.map((part) => ({ kind: "skill", name: part.path, description: "", ...part })) },
});

/** Answers each command the runner sends by what it is. `agent` scripts the OpenCode output. */
class FakeSandbox implements Sandbox {
  readonly execs: Array<Exec> = [];
  readied = 0;
  marked = false;
  killed = 0;
  agent: (signal: AbortSignal) => AsyncIterable<string>;
  agentExit = 0;
  diff: Array<string> = PATCH;
  ahead = 1;
  pushExit = 0;

  constructor(agent: Array<string> | ((signal: AbortSignal) => AsyncIterable<string>)) {
    this.agent = Array.isArray(agent) ? async function* () { yield* agent; } : agent;
  }

  async ready(): Promise<void> {
    this.readied += 1;
  }

  async exec(argv: Array<string>, options: ExecOptions = {}): Promise<SandboxProcess> {
    this.execs.push({ argv, options });
    if (argv[0] === "test") {return finished([], this.marked ? 0 : 1);}
    if (argv[0] === "mkdir") {
      this.marked = true;
      return finished([]);
    }
    if (argv[0] === "node") {return finished([]);}
    if (argv[0] === "git" && argv[1] === "push") {return finished(this.pushExit ? ["fatal: could not push"] : [], this.pushExit);}
    if (argv[0] === "bash") {
      const script = argv[2] ?? "";
      if (script.includes("git clone") || script.includes("git init")) {return finished(["base=main"]);}
      if (script.includes("diff --cached --no-color")) {return finished(this.diff);}
      if (script.includes("rev-list")) {return finished([`ahead=${this.ahead}`]);}
    }
    if (argv[0] === "opencode") {
      const signal = options.signal ?? new AbortController().signal;
      let resolveExit = ignoreExit;
      const exitCode = new Promise<number>((resolve) => { resolveExit = resolve; });
      const source = this.agent(signal);
      const exit = this.agentExit;
      const lines = (async function* () {
        for await (const item of source) {
          if (signal.aborted) {break;}
          yield item;
        }
        resolveExit(signal.aborted ? 137 : exit);
      })();
      return { lines, exitCode, kill: () => { this.killed += 1; resolveExit(137); } };
    }
    return finished([]);
  }

  envOf(command: string): Record<string, string> {
    return this.execs.find((exec) => exec.argv[0] === command)?.options.env ?? {};
  }
}

class FakeCore implements CoreRuns {
  started: Array<{ runId: string; sessionId: string; model: string; repoFullName: string | null }> = [];
  settled: Array<{ runId: string; usage: RunUsage }> = [];
  pulls: Array<PullRequestDraft> = [];
  failStart: HttpError | null = null;

  start(input: { runId: string; sessionId: string; model: string; repoFullName: string | null }) {
    if (this.failStart) {return Promise.reject(this.failStart);}
    this.started.push(input);
    return Promise.resolve({ openrouterKey: OR_KEY, githubToken: input.repoFullName ? GH_TOKEN : null });
  }

  settle(runId: string, usage: RunUsage) {
    this.settled.push({ runId, usage: { ...usage } });
    return Promise.resolve();
  }

  openPullRequest(_runId: string, draft: PullRequestDraft) {
    this.pulls.push(draft);
    return Promise.resolve("https://github.com/ada/app/pull/7");
  }
}

const input = (over: Partial<RunInput> = {}): RunInput => ({
  sessionId: SESSION,
  userId: USER,
  prompt: "Rename the old flag\nand update the tests",
  model: "anthropic/claude-sonnet-5-5",
  plugins: [],
  repoFullName: "ada/app",
  prUrl: null,
  ...over,
});

const run = async (sandbox: FakeSandbox, core: FakeCore, over: Partial<RunInput> = {}, signal = new AbortController().signal, limits = { wallMs: 60_000, silentMs: 60_000 }) => {
  const events: Array<RunnerEvent> = [];
  const stored: Array<string> = [];
  const runner = new ContainerRunner({ sandbox, core: () => core, limits });
  const outcome = await runner.run(input({ setPrUrl: async (url) => { stored.push(url); }, ...over }), async (event) => { events.push(event); }, signal);
  return { outcome, events, stored, runner };
};

test("a run clones the repo, streams the agent, commits, pushes, opens the pull request, and settles the tokens", async () => {
  const sandbox = new FakeSandbox([
    text("Looking at the flag."),
    tool("edit", { filePath: "src/app.ts", oldString: "secret file body" }),
    step(1200, 300, { reasoning: 50, read: 4000, write: 100 }),
    text(`Done. Used ${OR_KEY} to call the model.`),
    step(800, 200),
  ]);
  const core = new FakeCore();
  const { outcome, events, stored } = await run(sandbox, core);
  assert.equal(outcome, "completed");
  const kinds = events.map((event) => `${event.kind}:${String(event.payload.phase ?? event.payload.name ?? "")}`);
  assert.deepEqual(kinds, [
    "status:preparing", "status:running", "token:", "tool:edit", "token:", "diff:", "status:pushed", "status:pull_request", "done:",
  ]);
  assert.deepEqual(core.started, [{ runId: core.settled[0]?.runId, sessionId: SESSION, model: "anthropic/claude-sonnet-5-5", repoFullName: "ada/app" }]);
  assert.deepEqual(core.settled[0]?.usage, { input: 2000, output: 500, reasoning: 50, cacheRead: 4000, cacheWrite: 100 });
  assert.deepEqual(stored, ["https://github.com/ada/app/pull/7"]);
  assert.equal(core.pulls[0]?.head, branchOf(SESSION));
  assert.equal(core.pulls[0]?.base, "main");
  assert.equal(core.pulls[0]?.title, "Rename the old flag");
  const done = events.at(-1)?.payload ?? {};
  assert.equal(done.prUrl, "https://github.com/ada/app/pull/7");
  assert.equal(done.model, "anthropic/claude-sonnet-5-5");
  assert.equal(done.filesChanged, 1);
  assert.deepEqual(events.find((event) => event.kind === "tool")?.payload.input, { filePath: "src/app.ts" });
  assert.equal(events.find((event) => event.kind === "diff")?.payload.path, "src/app.ts");
});

test("secrets stay out of events and each reaches only the command that needs it", async () => {
  const sandbox = new FakeSandbox([text(`key ${OR_KEY} token ${GH_TOKEN} url https://x-access-token:${GH_TOKEN}@github.com/ada/app`), step(1, 1)]);
  const core = new FakeCore();
  const { events } = await run(sandbox, core);
  const stored = JSON.stringify(events);
  assert.doesNotMatch(stored, /sk-or-v1-/);
  assert.doesNotMatch(stored, /ghs_/);
  const agentEnv = sandbox.envOf("opencode");
  assert.equal(agentEnv.OPENROUTER_API_KEY, OR_KEY);
  assert.equal(Object.values(agentEnv).some((value) => value.includes(GH_TOKEN)), false);
  assert.equal(agentEnv.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.doesNotMatch(agentEnv.OPENCODE_CONFIG_CONTENT ?? "", /sk-or-v1-/);
  for (const exec of sandbox.execs) {
    const values = Object.values(exec.options.env ?? {}).join(" ") + exec.argv.join(" ");
    const needsToken = exec.argv[0] === "git" || (exec.argv[2] ?? "").includes("git clone");
    assert.equal(values.includes(GH_TOKEN), needsToken, exec.argv.join(" "));
    if (exec.argv[0] !== "opencode") {assert.equal(values.includes(OR_KEY), false);}
  }
});

test("cancel kills the agent, ends cancelled, and still settles what was used", async () => {
  const ac = new AbortController();
  const sandbox = new FakeSandbox(async function* (signal) {
    yield step(100, 10);
    yield text("working");
    await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
  });
  const core = new FakeCore();
  const pending = run(sandbox, core, {}, ac.signal);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  ac.abort();
  const { outcome, events } = await pending;
  assert.equal(outcome, "cancelled");
  assert.ok(sandbox.killed >= 1);
  assert.equal(events.some((event) => event.kind === "done" || event.kind === "diff"), false);
  assert.deepEqual(core.settled[0]?.usage, { input: 100, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(core.pulls.length, 0);
});

test("an agent error ends failed with AGENT_FAILED and settles", async () => {
  const sandbox = new FakeSandbox([step(10, 1), line({ type: "error", error: { name: "APIError", data: { message: `rate limited for ${OR_KEY}` } } })]);
  sandbox.agentExit = 1;
  const core = new FakeCore();
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  const error = events.at(-1);
  assert.equal(error?.kind, "error");
  assert.equal(error?.payload.code, "AGENT_FAILED");
  assert.match(String(error?.payload.message), /rate limited for \[redacted\]/);
  assert.equal(core.settled.length, 1);
});

test("no credits: the run fails with the core error and nothing starts in the sandbox", async () => {
  const sandbox = new FakeSandbox([]);
  const core = new FakeCore();
  core.failStart = new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "INSUFFICIENT_CREDITS");
  assert.equal(sandbox.execs.length, 0);
  assert.equal(core.settled.length, 0);
});

test("a session without a model fails before any credit is reserved", async () => {
  const core = new FakeCore();
  const { outcome, events } = await run(new FakeSandbox([]), core, { model: null });
  assert.equal(outcome, "failed");
  assert.equal(events[0]?.payload.code, "MODEL_REQUIRED");
  assert.equal(core.started.length, 0);
});

test("a silent agent is stopped as AGENT_STALLED and a long run as RUN_TIMEOUT", async () => {
  const stalled = await run(hang(), new FakeCore(), {}, new AbortController().signal, { wallMs: 60_000, silentMs: 30 });
  assert.equal(stalled.outcome, "failed");
  assert.equal(stalled.events.at(-1)?.payload.code, "AGENT_STALLED");
  const slow = new FakeCore();
  const timedOut = await run(hang(), slow, {}, new AbortController().signal, { wallMs: 40, silentMs: 60_000 });
  assert.equal(timedOut.outcome, "failed");
  assert.equal(timedOut.events.at(-1)?.payload.code, "RUN_TIMEOUT");
  assert.equal(slow.settled[0]?.usage.input, 5);
});

test("a session without a repository works in a scratch folder and opens no pull request", async () => {
  const sandbox = new FakeSandbox([text("print('hi')"), step(3, 3)]);
  const core = new FakeCore();
  const { outcome, events } = await run(sandbox, core, { repoFullName: null });
  assert.equal(outcome, "completed");
  assert.equal(core.pulls.length, 0);
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "git"), false);
  assert.equal(events.at(-1)?.payload.prUrl, undefined);
  assert.equal(sandbox.envOf("opencode").OPENROUTER_API_KEY, OR_KEY);
});

test("a follow-up pushes to the open pull request instead of opening another, and keeps the agent session", async () => {
  const sandbox = new FakeSandbox([text("again"), step(1, 1)]);
  const core = new FakeCore();
  const first = await run(sandbox, core, { prUrl: "https://github.com/ada/app/pull/3" });
  assert.equal(first.outcome, "completed");
  assert.equal(core.pulls.length, 0);
  assert.equal(first.events.at(-1)?.payload.prUrl, "https://github.com/ada/app/pull/3");
  await first.runner.run(input({ prUrl: "https://github.com/ada/app/pull/3" }), async () => undefined, new AbortController().signal);
  const agentCalls = sandbox.execs.filter((exec) => exec.argv[0] === "opencode");
  assert.equal(agentCalls[0]?.argv.includes("--session"), false);
  assert.deepEqual(agentCalls[1]?.argv.slice(agentCalls[1].argv.indexOf("--session"), agentCalls[1].argv.indexOf("--session") + 2), ["--session", "ses_1"]);
  assert.equal(sandbox.readied, 1);
});

test("a push that fails ends the run failed with PUSH_FAILED", async () => {
  const sandbox = new FakeSandbox([text("x"), step(1, 1)]);
  sandbox.pushExit = 1;
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "PUSH_FAILED");
});

test("every Code model is routed to OpenRouter and declared in the agent config without a key", () => {
  assert.deepEqual([...OPENROUTER_MODEL.keys()].sort(), allowedModels("ULTRA").sort());
  for (const [model, routed] of OPENROUTER_MODEL) {
    const config: unknown = JSON.parse(opencodeConfig(routed));
    assert.ok(isJsonObject(config) && isJsonObject(config.provider) && isJsonObject(config.provider.push));
    const push = config.provider.push;
    assert.equal(config.model, `push/${routed}`, model);
    assert.ok(isJsonObject(push.models));
    const declared = push.models[routed];
    assert.ok(isJsonObject(declared) && isJsonObject(declared.limit) && isJsonObject(declared.modalities), routed);
    assert.equal(declared.tool_call, true);
    assert.ok(Number(declared.limit.output) > 0 && Number(declared.limit.context) >= 1_000_000, routed);
    assert.deepEqual(declared.modalities.input, ["text", "image"]);
    assert.ok(isJsonObject(push.options) && push.options.apiKey === "{env:OPENROUTER_API_KEY}");
  }
});

test("agent lines map to events; unknown or broken lines give nothing", () => {
  const scrub = redactor([]);
  assert.deepEqual(parseAgentLine("not json", scrub).events, []);
  assert.deepEqual(parseAgentLine(line({ type: "step_start", part: {} }), scrub).events, []);
  assert.deepEqual(parseAgentLine(text("  "), scrub).events, []);
  const failedTool = parseAgentLine(line({ type: "tool_use", part: { tool: "bash", state: { status: "error", input: { command: "npm test" }, error: "exit 1" } } }), scrub);
  assert.deepEqual(failedTool.events[0]?.payload, { name: "bash", status: "error", input: { command: "npm test" }, error: "exit 1" });
  assert.deepEqual(parseAgentLine(step(7, 3, { reasoning: 2 }), scrub).usage, { input: 7, output: 3, reasoning: 2, cacheRead: 0, cacheWrite: 0 });
});

test("diff events cut large patches and cap the file count", () => {
  const scrub = redactor([]);
  const big = ["diff --git a/a.txt b/a.txt", "+".repeat(40_000)].join("\n");
  const [event] = diffEvents(big, scrub);
  assert.equal(event?.payload.truncated, true);
  const many = Array.from({ length: 45 }, (_, i) => `diff --git a/f${i} b/f${i}\n+x`).join("\n");
  const events = diffEvents(many, scrub);
  assert.equal(events.filter((item) => item.kind === "diff").length, 40);
  assert.equal(events.at(-1)?.payload.moreFiles, 5);
});

test("plugin bundles install under one folder per plugin; unsafe paths are skipped", () => {
  const files = pluginFiles([
    plugin("pstack", [{ path: "skills/poteto-mode/SKILL.md", body: "a" }, { path: "agents/x.md", body: "b" }, { path: "skills/../../etc/passwd", body: "c" }]),
    plugin("push-app", []),
  ]);
  assert.deepEqual(files, [
    { path: "skills/pstack/poteto-mode/SKILL.md", body: "a" },
    { path: "agents/pstack/x.md", body: "b" },
  ]);
});

test("sandbox output splits into lines across chunks", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("one\ntw"));
      controller.enqueue(encoder.encode("o\r\nthree"));
      controller.close();
    },
  });
  const lines: Array<string> = [];
  for await (const item of linesOf(stream)) {lines.push(item);}
  assert.deepEqual(lines, ["one", "two", "three"]);
});

const AT = "2026-12-16T00:00:00.000Z";

async function liveSession(store: MemoryStore): Promise<string> {
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: USER, title: "Code", repoFullName: "ada/app", conversationId: null, approvalId: null, botId: null,
    model: "anthropic/claude-haiku-5-5", idempotencyKey: null, at: AT,
  });
  return id;
}

function post(rt: SessionRuntime, path: string, session: string, body?: string): Promise<Response> {
  const headers = new Headers({ "x-push-act-as": USER, "x-code-session": session });
  return rt.fetch(new Request(`https://code-session${path}`, { method: "POST", headers, body }));
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !await check(); i++) {await new Promise((resolve) => { setTimeout(resolve, 5); });}
  assert.ok(await check(), "condition never held");
}

test("through the session runtime: /cancel stops the agent, the session goes idle, and the run settles", async () => {
  const store = new MemoryStore();
  const sandbox = new FakeSandbox(async function* (signal) {
    yield text("starting");
    await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
  });
  const core = new FakeCore();
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), { secret: "", origin: "", fetchImpl: fetch, nowMs: () => 0 });
  const id = await liveSession(store);
  assert.equal((await post(rt, "/start", id, JSON.stringify({ text: "add a test" }))).status, 202);
  await until(() => sandbox.execs.some((exec) => exec.argv[0] === "opencode"));
  const cancelled = await post(rt, "/cancel", id);
  assert.equal(cancelled.status, 200);
  assert.equal((await store.getSession(id))?.status, "idle");
  await until(() => core.settled.length === 1);
  assert.ok(sandbox.killed >= 1);
  assert.equal(core.started[0]?.model, "anthropic/claude-haiku-5-5");
});

test("through the session runtime: a finished run stores the pull request and the answer on the session", async () => {
  const store = new MemoryStore();
  const sandbox = new FakeSandbox([text("Added the test."), step(10, 5)]);
  const core = new FakeCore();
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), { secret: "", origin: "", fetchImpl: fetch, nowMs: () => 0 });
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "add a test", model: "openai/gpt-6-luna" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  const session = await store.getSession(id);
  assert.equal(session?.prUrl, "https://github.com/ada/app/pull/7");
  assert.equal(core.started[0]?.model, "openai/gpt-6-luna");
  const messages = await store.listMessages(id);
  assert.equal(messages.at(-1)?.role, "assistant");
  assert.equal(messages.at(-1)?.body, "Added the test.");
});
