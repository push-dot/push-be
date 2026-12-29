import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ContainerRunner } from "../src/agent.ts";
import { CHECKPOINT, CHECKPOINT_FILE, RESTORE, branchOf } from "../src/agent-git.ts";
import { ACTION_RULES, PUSH_ACTION, actionDraftOf, replyRules } from "../src/agent-actions.ts";
import { TOKEN_ENV, ownKeyConfig, INSTALL_PLUGINS, OPENROUTER_MODEL, PROXIED_KEY, opencodeConfig, pluginFiles } from "../src/agent-config.ts";
import { diffEvents, lastLines, maskDiff, parseAgentLine, redactor } from "../src/agent-output.ts";
import { RunError, failureOf as runFailureOf } from "../src/agent-error.ts";
import { failureOf as publishFailureOf } from "../src/session-values.ts";
import type { Action, ActionDraft } from "../src/actions.ts";
import { coreRuns } from "../src/core-runs.ts";
import type { CoreRuns, LostRun, PublishedAs, PullRequestDraft, RunUsage } from "../src/core-runs.ts";
import { HttpError, isJsonObject } from "../src/http.ts";
import { DiffTally, presentPublish } from "../src/publish.ts";
import type { Publish, PublishDraft } from "../src/publish.ts";
import type { JsonObject } from "../src/http.ts";
import { allowedModels } from "../src/models.ts";
import type { ResolvedPlugin } from "../src/plugins.ts";
import { ANSWER_PATH, NO_FUNDS_MARK, forwardToOpenRouter, reportAnswer } from "../src/egress.ts";
import { forwardOwnKey } from "../src/own-key.ts";
import type { CheckpointStore, Proposal, RunInput, RunnerEvent, StoredCheckpoint } from "../src/runner.ts";
import { bucketCheckpoint } from "../src/checkpoint.ts";
import { SandboxError, containerSandbox, instanceOf, linesOf } from "../src/sandbox.ts";
import { SessionRuntime } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";
import type { ContainerLike, ExecOptions, Instance, OwnRun, ReadyTiming, KeyProxy, Sandbox, SandboxProcess, StartWhy } from "../src/sandbox.ts";
import { MemoryBucket } from "./memory-bucket.ts";

const SESSION = "0f3c2a1b-1111-4222-8333-444455556666";
const USER = "12345678-1234-4678-9234-567812345678";
const OR_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const GH_TOKEN = "ghs_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
/** A GitHub App user-to-server token, as core hands it out when the user authorized the app. */
const USER_TOKEN = "ghu_UserTokenABCDEFGHIJKLMNOPQRSTUVWXYZ0123";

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
const ignore = (): void => undefined;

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
  instance: Instance = "standard-1";
  /** A fake clock: ready() and the checkout move it forward by these. */
  clock = { now: 0 };
  boot: ReadyTiming = { startMs: 0, readyMs: 0 };
  cloneMs = 0;
  /** What the checkout prints and exits with. */
  cloneOutput: { lines: Array<string>; exit: number } | null = null;
  /** How long the warm probe and the commit script move the fake clock. */
  checkMs = 0;
  commitMs = 0;
  readied = 0;
  /** The container stopped under the run. */
  gone = false;
  alive(): Promise<boolean> { return Promise.resolve(!this.gone); }
  readyWhy: Array<StartWhy> = [];
  marked = false;
  killed = 0;
  agent: (signal: AbortSignal) => AsyncIterable<string>;
  agentExit = 0;
  keyProxy: KeyProxy | undefined = { setKey: async () => undefined, setOwnRun: async () => undefined };
  allowlist?: boolean;
  diff: Array<string> = PATCH;
  ahead = 1;
  pushExit = 0;
  /** HEAD after the checkout: what a restored bundle leaves. */
  head = "c0ffee1";
  /** Checkpoint script: runs, whether the tree stays the same, whether it fails. */
  checkpoints = 0;
  checkpointStable = false;
  checkpointFails = false;
  restoreExit = 0;
  /** The restore script finds the checkpoint's commit unrelated to HEAD. */
  restoreRefused = false;
  bundle = "bundle-1";
  /** Lines push-action left in the proposals file. */
  proposals: Array<string> = [];

  constructor(agent: Array<string> | ((signal: AbortSignal) => AsyncIterable<string>)) {
    this.agent = Array.isArray(agent) ? async function* () { yield* agent; } : agent;
  }

  /** ready() waits until it is aborted, like a container that takes long to start. */
  hangReady = false;
  readyAborted = false;

  async ready(signal: AbortSignal | undefined, why: StartWhy): Promise<ReadyTiming> {
    this.readied += 1;
    this.readyWhy.push(why);
    if (this.hangReady && signal) {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          this.readyAborted = true;
          reject(signal.reason);
        }, { once: true });
      });
    }
    this.clock.now += this.boot.startMs + this.boot.readyMs;
    return this.boot;
  }

  async exec(argv: Array<string>, options: ExecOptions = {}): Promise<SandboxProcess> {
    this.execs.push({ argv, options });
    if (argv[0] === "test") {
      this.clock.now += this.checkMs;
      return finished([], this.marked ? 0 : 1);
    }
    if (argv[0] === "mkdir") {
      this.marked = true;
      return finished([]);
    }
    if (argv[0] === "node") {return finished([]);}
    // A failing push echoes the credential, as a misconfigured remote can: the scrub must catch it.
    if (argv[0] === "git" && argv[1] === "push") {return finished(this.pushExit ? [`fatal: could not push with ${options.env?.PUSH_GIT_TOKEN ?? ""}`] : [], this.pushExit);}
    if (argv[0] === "git" && argv.includes("diff")) {return finished(this.diff);}
    if (argv[0] === "base64") {return finished([btoa(this.bundle)]);}
    if (argv[0] === "bash") {
      const script = argv[2] ?? "";
      if (script.includes("git clone") || script.includes("git init")) {
        this.clock.now += this.cloneMs;
        if (this.cloneOutput) {return finished(this.cloneOutput.lines, this.cloneOutput.exit);}
        return finished(["base=main", `head=${this.head}`]);
      }
      if (script.includes("push-checkpoint.index")) {
        this.checkpoints += 1;
        if (this.checkpointFails) {return finished(["fatal: checkpoint broke"], 1);}
        const tree = this.checkpointStable ? "t0" : `t${this.checkpoints}`;
        if (options.env?.PUSH_LAST_TREE === tree) {return finished([`tree=${tree}`, "same=1"]);}
        return finished([`tree=${tree}`, "parent=c0ffee1", "commit=abc", "size=8"]);
      }
      if (script.includes("refs/push/checkpoint") && script.includes("FETCH_HEAD")) {return finished([this.restoreRefused ? "refused=1" : "restored=1"], this.restoreExit);}
      if (script.includes("diff --cached --no-color")) {return finished(this.diff);}
      if (script.includes("git bundle create")) {return finished(["sha=c0ffee1", "size=8"]);}
      if (script.includes("rev-list")) {
        this.clock.now += this.commitMs;
        return finished([`ahead=${this.ahead}`]);
      }
      if (script.includes("actions.jsonl")) {return finished(this.proposals);}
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

type StartInput = Parameters<CoreRuns["start"]>[0];

class FakeCore implements CoreRuns {
  started: Array<StartInput> = [];
  settled: Array<{ runId: string; usage: RunUsage; instance: Instance; waive?: boolean; keyRefused?: boolean; providerRefused?: boolean }> = [];
  pulls: Array<PullRequestDraft> = [];
  failStart: HttpError | null = null;
  timing: JsonObject | null = null;
  purchased = false;
  /** Each call, in order: start, key (when asked), keyed (when answered), settle. */
  calls: Array<string> = [];
  keys: Array<string> = [];
  failKey: HttpError | null = null;
  /** The key answers once this settles. */
  keyGate: Promise<void> | null = null;
  /** Runs as the key answers, before the runner sees it. */
  onKey: (() => void) | null = null;

  start(input: StartInput) {
    this.calls.push("start");
    if (this.failStart) {return Promise.reject(this.failStart);}
    this.started.push(input);
    return Promise.resolve({ githubToken: input.repoFullName ? GH_TOKEN : null, purchasedCredits: this.purchased, timing: this.timing });
  }

  async key(runId: string) {
    this.calls.push("key");
    this.keys.push(runId);
    if (this.keyGate) {await this.keyGate;}
    this.onKey?.();
    this.calls.push("keyed");
    if (this.failKey) {throw this.failKey;}
    return OR_KEY;
  }

  /** What each settle said of a lost run, and how many of the next ones fail. */
  lostSettles: Array<LostRun | undefined> = [];
  failSettles = 0;
  lostFree = true;
  reported: Array<{ runId: string; ready: boolean }> = [];
  failChanges = false;

  settle(runId: string, usage: RunUsage, instance: Instance, waive?: boolean, keyRefused?: boolean, providerRefused?: boolean, lost?: LostRun) {
    this.calls.push("settle");
    if (this.failSettles > 0) {
      this.failSettles -= 1;
      return Promise.reject(new HttpError(503, "TEMPORARILY_UNAVAILABLE", "core is away"));
    }
    this.settled.push({ runId, usage: { ...usage }, instance, waive, keyRefused, providerRefused });
    this.lostSettles.push(lost);
    return Promise.resolve(Boolean(lost) && !lost?.changes && this.lostFree);
  }

  changes(runId: string, ready: boolean) {
    if (this.failChanges) {return Promise.reject(new HttpError(503, "TEMPORARILY_UNAVAILABLE", "core is away"));}
    this.reported.push({ runId, ready });
    return Promise.resolve();
  }

  lost() {
    return Promise.resolve({ free: true, changes: false });
  }

  openPullRequest(_runId: string, draft: PullRequestDraft) {
    this.pulls.push(draft);
    return Promise.resolve("https://github.com/ada/app/pull/7");
  }

  pushTokens: Array<string> = [];
  failPush: Error | null = null;
  pushAs: PublishedAs = "app";

  pushToken(runId: string) {
    if (this.failPush) {return Promise.reject(this.failPush);}
    this.pushTokens.push(runId);
    return Promise.resolve({ token: this.pushAs === "user" ? USER_TOKEN : GH_TOKEN, as: this.pushAs });
  }
}

/** What the session runtime does with a draft, kept for the test. */
const keep = (drafts: Array<PublishDraft>) => (draft: PublishDraft): Promise<Publish> => {
  drafts.push(draft);
  const { bundle: _bundle, ...rest } = draft;
  return Promise.resolve({
    ...rest, id: "pub-1", sessionId: SESSION, status: "PENDING", objectKey: "k", prUrl: null, publishedAs: null, error: null, idempotencyKey: null,
    createdAt: "2026-12-16T00:00:00.000Z", publishedAt: null,
  });
};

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
  const drafts: Array<PublishDraft> = [];
  const runner = new ContainerRunner({ sandbox, core: () => core, limits });
  const outcome = await runner.run(input({ setPrUrl: async (url) => { stored.push(url); }, savePublish: keep(drafts), ...over }), async (event) => { events.push(event); }, signal);
  return { outcome, events, stored, runner, drafts };
};

test("a run clones the repo, streams the agent, commits, keeps the commits for approval without pushing, and settles the tokens", async () => {
  const sandbox = new FakeSandbox([
    text("Looking at the flag."),
    tool("edit", { filePath: "src/app.ts", oldString: "secret file body" }),
    step(1200, 300, { reasoning: 50, read: 4000, write: 100 }),
    text(`Done. Used ${OR_KEY} to call the model.`),
    step(800, 200),
  ]);
  const core = new FakeCore();
  const { outcome, events, stored, drafts } = await run(sandbox, core);
  assert.equal(outcome, "completed");
  const kinds = events.map((event) => `${event.kind}:${String(event.payload.phase ?? event.payload.name ?? "")}`);
  assert.deepEqual(kinds, [
    "status:preparing", "status:running", "token:", "tool:edit", "token:", "diff:", "publish_pending:", "done:",
  ]);
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "git" && exec.argv[1] === "push"), false);
  assert.equal(core.pulls.length, 0);
  assert.deepEqual(stored, []);
  const draft = drafts[0];
  assert.equal(draft?.branch, branchOf(SESSION));
  assert.equal(draft?.baseBranch, "main");
  assert.equal(draft?.commitSha, "c0ffee1");
  assert.equal(draft?.title, "Rename the old flag");
  assert.equal(new TextDecoder().decode(draft?.bundle), "bundle-1");
  assert.deepEqual(draft?.files, [{ path: "src/app.ts", status: "modified", added: 1, removed: 1 }]);
  const diffCall = sandbox.execs.find((exec) => exec.argv[0] === "git" && exec.argv.includes("diff"));
  assert.equal(diffCall?.argv.at(-1), "origin/main...HEAD");
  assert.deepEqual(events.find((event) => event.kind === "publish_pending")?.payload, {
    publishId: "pub-1", files: [{ path: "src/app.ts", status: "modified", added: 1, removed: 1 }], totals: { files: 1, added: 1, removed: 1 },
  });
  assert.deepEqual(core.started, [{ runId: core.settled[0]?.runId, sessionId: SESSION, model: "anthropic/claude-sonnet-5-5", repoFullName: "ada/app", ownKey: false, instance: "standard-1" }]);
  assert.deepEqual(core.settled[0]?.usage, { input: 2000, output: 500, reasoning: 50, cacheRead: 4000, cacheWrite: 100 });
  assert.equal(core.settled[0]?.waive, false);
  const done = events.at(-1)?.payload ?? {};
  assert.equal(done.prUrl, undefined);
  assert.equal(done.publishId, "pub-1");
  assert.equal(done.model, "anthropic/claude-sonnet-5-5");
  assert.equal(done.filesChanged, 1);
  assert.deepEqual(events.find((event) => event.kind === "tool")?.payload.input, { filePath: "src/app.ts" });
  assert.equal(events.find((event) => event.kind === "diff")?.payload.path, "src/app.ts");
});

test("secrets stay out of events and each reaches only the command that needs it", async () => {
  const sandbox = new FakeSandbox([text(`key ${OR_KEY} token ${GH_TOKEN} url https://x-access-token:${GH_TOKEN}@github.com/ada/app`), step(1, 1)]);
  const core = new FakeCore();
  const logged: Array<unknown> = [];
  const original = { info: console.info, error: console.error, log: console.log, warn: console.warn };
  for (const name of ["info", "error", "log", "warn"] as const) {console[name] = (...args: Array<unknown>) => { logged.push(args); };}
  let events: Array<RunnerEvent>;
  try {
    ({ events } = await run(sandbox, core));
  } finally {
    Object.assign(console, original);
  }
  assert.ok(logged.length > 0);
  assert.equal(JSON.stringify(logged).includes(OR_KEY) || JSON.stringify(logged).includes(GH_TOKEN), false);
  const stored = JSON.stringify(events);
  assert.doesNotMatch(stored, /sk-or-v1-/);
  assert.doesNotMatch(stored, /ghs_/);
  const agentEnv = sandbox.envOf("opencode");
  assert.equal(agentEnv.OPENROUTER_API_KEY, PROXIED_KEY);
  assert.equal(Object.values(agentEnv).some((value) => value.includes(GH_TOKEN)), false);
  assert.equal(agentEnv.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.doesNotMatch(agentEnv.OPENCODE_CONFIG_CONTENT ?? "", /sk-or-v1-/);
  for (const exec of sandbox.execs) {
    const values = Object.values(exec.options.env ?? {}).join(" ") + exec.argv.join(" ");
    const needsToken = (exec.argv[0] === "git" && exec.argv[1] === "push") || (exec.argv[2] ?? "").includes("git clone");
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

for (const [prompt, said] of [
  ["버그를 고쳐 주세요", "지금은 답을 만들 수 없어요. 잠시 뒤 다시 해 주세요."],
  ["Please fix the bug", "I can't answer right now. Please try again later."],
] as const) {
  test(`a model call refused for the provider's funds says only: ${said}`, async (t) => {
    const logged = t.mock.method(console, "error", () => undefined);
    const refused = await forwardToOpenRouter(
      new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: OPENROUTER_MODEL.values().next().value }) }),
      OR_KEY,
      async () => Response.json({ error: { message: "This request requires more credits, or fewer max_tokens. To increase, visit https://openrouter.ai/settings/credits", code: 402 } }, { status: 402 }),
    );
    assert.equal(refused.status, 402);
    const answered: unknown = await refused.json();
    assert.ok(isJsonObject(answered) && isJsonObject(answered.error));
    // OpenCode reports the answer's message, here with the status text in front.
    const sandbox = new FakeSandbox([line({ type: "error", error: { name: "APIError", data: { message: `Payment Required: ${String(answered.error.message)}` } } })]);
    sandbox.agentExit = 1;
    const core = new FakeCore();
    const { outcome, events } = await run(sandbox, core, { prompt });
    assert.equal(outcome, "failed");
    assert.equal(events.at(-1)?.payload.code, "AGENT_FAILED");
    assert.equal(events.at(-1)?.payload.message, said);
    assert.doesNotMatch(JSON.stringify(events), /openrouter\.ai|max_tokens|requires more/);
    assert.equal(core.settled.length, 1);
    const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.filter((text) => text === "code run refused: the AI provider answered 402").length, 1);
    assert.doesNotMatch(lines.join("\n"), /openrouter|max_tokens/);
  });
}

/** A run whose model calls, with these provider statuses, go through the key proxy and the session's object. */
const settledAfter = async (statuses: Array<number>, over: Partial<RunInput> = {}, unpinned: Array<"GET" | "POST"> = []) => {
  const env = { CODE_KEY_PROXY: "1" };
  let runner: ContainerRunner | null = null;
  let runId = "";
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (request: Request) => {
        assert.equal(new URL(request.url).pathname, ANSWER_PATH);
        const body: unknown = await request.json();
        assert.ok(isJsonObject(body) && typeof body.runId === "string" && typeof body.answered === "boolean");
        runner?.modelAnswer(body.runId, body.answered);
        return new Response(null, { status: 202 });
      },
    }),
  };
  const sandbox = new FakeSandbox(async function* () {
    // Calls outside the pinned paths, each answered 200, before the others.
    for (const method of unpinned) {
      await forwardToOpenRouter(new Request("https://openrouter.ai/api/v1/messages", { method }), env.CODE_KEY_PROXY, async () => Response.json({}), reportAnswer(namespace, SESSION, runId));
    }
    for (const status of statuses) {
      await forwardToOpenRouter(
        new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: OPENROUTER_MODEL.values().next().value }) }),
        env.CODE_KEY_PROXY, async () => Response.json({}, { status }), reportAnswer(namespace, SESSION, runId),
      );
    }
    yield line({ type: "error", error: { name: "APIError", data: { message: NO_FUNDS_MARK } } });
  });
  sandbox.agentExit = 1;
  sandbox.keyProxy = { setKey: async (_key, id) => { runId = id ?? runId; }, setOwnRun: async (own) => { runId = own?.runId ?? runId; } };
  const core = new FakeCore();
  runner = new ContainerRunner({ sandbox, core: () => core });
  await runner.run(input({ savePublish: keep([]), ...over }), async () => undefined, new AbortController().signal);
  return core.settled[0]?.providerRefused;
};

test("the settle says providerRefused when the proxy saw a 402 and no answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([402]), true);
});

test("the settle does not say providerRefused when a model answer came before the 402", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([200, 402]), false);
});

test("a POST outside the pinned paths that was answered counts as a model answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([402], {}, ["POST"]), false);
});

test("a GET outside the pinned paths does not count as a model answer", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([402], {}, ["GET"]), true);
});

test("the settle of a run on the user's own key never says providerRefused", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([402], { ownKey: true }), false);
});

test("an agent that only claims the refusal gets no providerRefused", async (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(await settledAfter([]), false);
});

test("a late report of another run changes nothing", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const sandbox = new FakeSandbox([line({ type: "error", error: { name: "APIError", data: { message: NO_FUNDS_MARK } } })]);
  const core = new FakeCore();
  const runner = new ContainerRunner({ sandbox, core: () => core });
  sandbox.keyProxy = { setKey: async (key) => { if (key) {runner.modelAnswer("an-earlier-run", false);} }, setOwnRun: async () => undefined };
  await runner.run(input({ savePublish: keep([]) }), async () => undefined, new AbortController().signal);
  assert.equal(core.settled[0]?.providerRefused, false);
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

test("an agent that ends with no text and no changes fails EMPTY_REPLY and settles with waive", async () => {
  const sandbox = new FakeSandbox([step(10, 1)]);
  sandbox.diff = [];
  sandbox.ahead = 0;
  const core = new FakeCore();
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  const error = events.at(-1);
  assert.equal(error?.kind, "error");
  assert.equal(error?.payload.code, "EMPTY_REPLY");
  assert.equal(events.some((event) => event.kind === "token" || event.kind === "done"), false);
  assert.equal(core.settled.length, 1);
  assert.equal(core.settled[0]?.waive, true);
});

test("an agent that ends with no text but a diff stores the fixed line and completes", async () => {
  const sandbox = new FakeSandbox([step(10, 1)]);
  const core = new FakeCore();
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((event) => event.kind === "token").map((event) => event.payload.text), [
    "Please review the 1 changed files.",
  ]);
  assert.equal(events.at(-1)?.kind, "done");
  assert.equal(events.at(-1)?.payload.summary, "Please review the 1 changed files.");
  assert.equal(core.settled[0]?.waive, false);

  const korean = await run(new FakeSandbox([step(1, 1)]), new FakeCore(), { prompt: "플래그 이름을 바꿔 줘" });
  const tokens = korean.events.filter((event) => event.kind === "token").map((event) => event.payload.text);
  assert.deepEqual(tokens, ["변경한 파일 1개를 확인해 주세요."]);
  assert.equal(korean.events.at(-1)?.payload.summary, "변경한 파일 1개를 확인해 주세요.");
});

test("no text and no diff but a proposed action stores the action line", async () => {
  const sandbox = new FakeSandbox([step(1, 1)]);
  sandbox.diff = [];
  sandbox.ahead = 0;
  sandbox.proposals = [line({ type: "issue", title: "Flaky test", body: null, target: null })];
  const action: Action = {
    id: "act-1", sessionId: SESSION, type: "issue", status: "PENDING", repo: "ada/app",
    target: { kind: "repo", number: null, url: null }, title: "Flaky test", body: null, merge: null,
    result: null, actedAs: null, error: null, idempotencyKey: null,
    createdAt: "2026-12-16T00:00:00.000Z", decidedAt: null,
  };
  const { outcome, events } = await run(sandbox, new FakeCore(), {
    proposeAction: () => Promise.resolve({ action, created: true }),
  });
  assert.equal(outcome, "completed");
  assert.deepEqual(events.filter((event) => event.kind === "token").map((event) => event.payload.text), [
    "I've added an action for you to review.",
  ]);
  assert.equal(events.at(-1)?.payload.summary, "I've added an action for you to review.");
});

test("no credits: the run fails with the core error and nothing starts in the sandbox", async () => {
  const sandbox = new FakeSandbox([]);
  const core = new FakeCore();
  core.failStart = new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "INSUFFICIENT_CREDITS");
  assert.equal(sandbox.execs.length, 0);
  assert.equal(sandbox.readied, 0);
  assert.deepEqual(core.calls, ["start"]);
  assert.equal(core.settled.length, 0);
});

test("a used up Code limit ends the run with the limit and the time it opens; other refusals keep their details to themselves", async () => {
  const core = new FakeCore();
  const details = { limit: "FIVE_HOURS", reason: "USED", opensAt: "2026-12-23T09:00:00Z" };
  core.failStart = new HttpError(429, "CODE_LIMIT_REACHED", "code limit reached", details);
  const refused = await run(new FakeSandbox([]), core);
  assert.equal(refused.outcome, "failed");
  assert.deepEqual([refused.events.at(-1)?.payload.code, refused.events.at(-1)?.payload.details], ["CODE_LIMIT_REACHED", details]);
  core.failStart = new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits", { reason: "RUNNING_TURNS" });
  assert.equal((await run(new FakeSandbox([]), core)).events.at(-1)?.payload.details, undefined);
});

test("a run on purchased credits says so when it starts and when it is done", async () => {
  for (const purchased of [true, false]) {
    const core = new FakeCore();
    core.purchased = purchased;
    const { events } = await run(new FakeSandbox([text("Done."), step(1, 1)]), core);
    const said = events.flatMap((event) => (event.payload.purchasedCredits ? [event.payload.phase ?? event.kind] : []));
    assert.deepEqual(said, purchased ? ["running", "done"] : []);
  }
});

test("the agent waits for both the key and the container: the container starts before the key answers", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  const core = new FakeCore();
  let answer = ignore;
  core.keyGate = new Promise((resolve) => { answer = resolve; });
  const pending = run(sandbox, core);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  // The key is still out; the container is up, cloned and set up, and the agent has not launched.
  assert.deepEqual(core.calls, ["start", "key"]);
  assert.equal(sandbox.readied, 1);
  assert.equal(sandbox.readyWhy[0]?.reason, "run");
  assert.ok(sandbox.execs.some((exec) => (exec.argv[2] ?? "").includes("git clone")));
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "opencode"), false);
  answer();
  const { outcome, events } = await pending;
  assert.equal(outcome, "completed");
  assert.deepEqual(core.calls, ["start", "key", "keyed", "settle"]);
  assert.equal(sandbox.envOf("opencode").OPENROUTER_API_KEY, PROXIED_KEY);
  assert.deepEqual(core.keys, [core.settled[0]?.runId]);
  assert.deepEqual(events.slice(0, 2).map((event) => event.payload.phase), ["preparing", "running"]);
});

test("a key core cannot issue stops the container work and fails the run without launching the agent", async () => {
  const sandbox = new FakeSandbox([text("never")]);
  sandbox.hangReady = true;
  const core = new FakeCore();
  core.keyGate = new Promise((resolve) => { setTimeout(resolve, 5); });
  core.failKey = new HttpError(502, "MODEL_KEY_ERROR", "could not issue a run key");
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "MODEL_KEY_ERROR");
  assert.equal(sandbox.readyAborted, true);
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "opencode" || exec.argv[0] === "bash"), false);
  // Core released the reservation when the key failed; the settle after it charges nothing and only retries a revoke.
  assert.deepEqual(core.calls, ["start", "key", "keyed", "settle"]);
  assert.deepEqual(core.settled[0]?.usage, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
});

test("a container that fails waits for the key, then settles so core revokes it", async () => {
  const sandbox = new FakeSandbox([text("never")]);
  sandbox.cloneOutput = { lines: [`fatal: repository not found ${GH_TOKEN}`], exit: 128 };
  const core = new FakeCore();
  core.keyGate = new Promise((resolve) => { setTimeout(resolve, 10); });
  const { outcome, events } = await run(sandbox, core);
  assert.equal(outcome, "failed");
  const error = events.at(-1)?.payload ?? {};
  assert.equal(error.code, "REPO_CHECKOUT_FAILED");
  assert.equal(JSON.stringify(events).includes(GH_TOKEN), false);
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "opencode"), false);
  // The key answered before settle, so its hash is stored and settle revokes it.
  assert.deepEqual(core.calls, ["start", "key", "keyed", "settle"]);
  assert.equal(core.settled.length, 1);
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
  assert.equal(sandbox.envOf("opencode").OPENROUTER_API_KEY, PROXIED_KEY);
});

test("a follow-up keeps the open pull request link and the agent session", async () => {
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

test("no new commits leave no publish", async () => {
  const sandbox = new FakeSandbox([text("nothing to change"), step(1, 1)]);
  sandbox.ahead = 0;
  const { outcome, events, drafts } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "completed");
  assert.equal(drafts.length, 0);
  assert.equal(events.some((event) => event.kind === "publish_pending"), false);
});

test("the unapproved commits of the session are unpacked before the run and the checkout starts from them", async () => {
  const sandbox = new FakeSandbox([text("more"), step(1, 1)]);
  await run(sandbox, new FakeCore(), { pending: new TextEncoder().encode("old-bundle") });
  const placed = sandbox.execs.find((exec) => exec.argv[0] === "node" && (exec.argv[2] ?? "").includes("pending.bundle"));
  assert.equal(placed?.options.stdin, btoa("old-bundle"));
  const order = sandbox.execs.map((exec) => exec.argv[0] === "node" ? "node" : (exec.argv[2] ?? "").includes("git clone") ? "prepare" : "");
  assert.ok(order.indexOf("node") < order.indexOf("prepare"));
});

const PUBLISH: Publish = {
  id: "pub-1", sessionId: SESSION, runId: "run-1", status: "PENDING", repo: "ada/app", branch: branchOf(SESSION), baseBranch: "main",
  commitSha: "c0ffee1", title: "Rename the old flag", summary: "Renamed it.", files: [], diff: "", diffTruncated: false,
  objectKey: "k", prUrl: null, publishedAs: null, error: null, idempotencyKey: null, createdAt: "2026-12-16T00:00:00.000Z", publishedAt: null,
};

test("an approved publish is restored from its bundle, pushed to the session branch only, and opens the pull request", async () => {
  const sandbox = new FakeSandbox([]);
  const core = new FakeCore();
  const runner = new ContainerRunner({ sandbox, core: () => core });
  const result = await runner.publish({ sessionId: SESSION, userId: USER, publish: PUBLISH, bundle: new TextEncoder().encode("b"), prUrl: null }, new AbortController().signal);
  assert.deepEqual(result, { prUrl: "https://github.com/ada/app/pull/7", publishedAs: "app" });
  assert.deepEqual(sandbox.readyWhy, [{ sessionId: SESSION, reason: "publish" }]);
  assert.deepEqual(core.pushTokens, ["run-1"]);
  const push = sandbox.execs.find((exec) => exec.argv[0] === "git" && exec.argv[1] === "push");
  assert.deepEqual(push?.argv, ["git", "push", "--quiet", "origin", `c0ffee1:refs/heads/${branchOf(SESSION)}`]);
  assert.equal(push?.options.env?.PUSH_GIT_TOKEN, GH_TOKEN);
  assert.deepEqual(core.pulls[0], { head: branchOf(SESSION), base: "main", title: "Rename the old flag", body: `Renamed it.\n\nPush Code session: ${SESSION}` });
  const again = await runner.publish({ sessionId: SESSION, userId: USER, publish: PUBLISH, bundle: new Uint8Array(1), prUrl: "https://github.com/ada/app/pull/3" }, new AbortController().signal);
  assert.deepEqual(again, { prUrl: "https://github.com/ada/app/pull/3", publishedAs: "app" });
  assert.equal(core.pulls.length, 1);
});

test("a publish pushes with the user's token when core hands one out, and the token never shows in a failure", async () => {
  const core = new FakeCore();
  core.pushAs = "user";
  const sandbox = new FakeSandbox([]);
  const job = { sessionId: SESSION, userId: USER, publish: PUBLISH, bundle: new Uint8Array(1), prUrl: null };
  const result = await new ContainerRunner({ sandbox, core: () => core }).publish(job, new AbortController().signal);
  assert.deepEqual(result, { prUrl: "https://github.com/ada/app/pull/7", publishedAs: "user" });
  const push = sandbox.execs.find((exec) => exec.argv[0] === "git" && exec.argv[1] === "push");
  assert.equal(push?.options.env?.PUSH_GIT_TOKEN, USER_TOKEN);
  assert.equal(JSON.stringify(push?.argv).includes(USER_TOKEN), false);

  const rejected = new FakeSandbox([]);
  rejected.pushExit = 1;
  const failure = await new ContainerRunner({ sandbox: rejected, core: () => core }).publish(job, new AbortController().signal).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof Error);
  assert.match(failure.message, /could not push with \[redacted\]/);
  assert.equal(failure.message.includes(USER_TOKEN), false);
});

test("the scrub removes GitHub user and refresh tokens even when it was not told about them", () => {
  const scrub = redactor([]);
  assert.equal(scrub(`a ${USER_TOKEN} b ghr_RefreshTokenABCDEFGHIJKLMNOPQRSTUVWXYZ c`), "a [redacted] b [redacted] c");
  assert.equal(redactor(["opaque-user-token-1"])("x opaque-user-token-1 y"), "x [redacted] y");
});

test("approve refuses the base branch, a bundle that does not restore, and a push GitHub rejects", async () => {
  const core = new FakeCore();
  const job = { sessionId: SESSION, userId: USER, publish: PUBLISH, bundle: new Uint8Array(1), prUrl: null };
  const signal = new AbortController().signal;
  const base = new ContainerRunner({ sandbox: new FakeSandbox([]), core: () => core });
  await assert.rejects(base.publish({ ...job, publish: { ...PUBLISH, branch: "main" } }, signal), { code: "PROTECTED_BRANCH" });
  const stale = new FakeSandbox([]);
  stale.head = "other";
  await assert.rejects(new ContainerRunner({ sandbox: stale, core: () => core }).publish(job, signal), { code: "PUBLISH_STALE" });
  assert.equal(stale.execs.some((exec) => exec.argv[1] === "push"), false);
  const rejected = new FakeSandbox([]);
  rejected.pushExit = 1;
  await assert.rejects(new ContainerRunner({ sandbox: rejected, core: () => core }).publish(job, signal), { code: "PUSH_FAILED" });
});

test("the diff tally counts every file and line but keeps only the first MiB of text", () => {
  const tally = new DiffTally();
  for (const line of [
    "diff --git a/new.ts b/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1,2 @@", "+a", "+--b",
    "diff --git a/old.ts b/old.ts", "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
    "diff --git a/a.ts b/b.ts", "similarity index 90%", "rename from a.ts", "rename to b.ts",
    "diff --git a/bin.png b/bin.png", "Binary files a/bin.png and b/bin.png differ",
  ]) {tally.add(line);}
  assert.deepEqual(tally.files, [
    { path: "new.ts", status: "added", added: 2, removed: 0 },
    { path: "old.ts", status: "deleted", added: 0, removed: 1 },
    { path: "b.ts", status: "renamed", added: 0, removed: 0 },
    { path: "bin.png", status: "modified", added: 0, removed: 0 },
  ]);
  assert.equal(tally.truncated, false);
  const big = new DiffTally();
  big.add("diff --git a/f b/f");
  big.add("@@ -1 +1 @@");
  for (let i = 0; i < 20_000; i++) {big.add(`+${"x".repeat(99)}`);}
  assert.equal(big.truncated, true);
  assert.ok(big.diff.length <= 1024 * 1024);
  assert.equal(big.files[0]?.added, 20_000);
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
    plugin("no-parts", []),
  ]);
  assert.deepEqual(files, [
    { path: "skills/pstack/poteto-mode/SKILL.md", body: "a" },
    { path: "agents/pstack/x.md", body: "b" },
  ]);
});

test("a run records its cold-start phases on the done event and logs them as one line, without secrets or the prompt", async () => {
  const sandbox = new FakeSandbox(async function* () {
    sandbox.clock.now += 7000;
    yield text("first words");
    sandbox.clock.now += 5000;
    yield step(1, 1);
  });
  sandbox.instance = "standard-1";
  sandbox.boot = { startMs: 300, readyMs: 4700 };
  sandbox.cloneMs = 2500;
  sandbox.checkMs = 50;
  sandbox.commitMs = 600;
  const core = new FakeCore();
  core.timing = { lookup: 120, stale: 60, reserve: 700, github: 650 };
  // The container is set up at 7550 ms; the key answers later, at 9000 ms, and the agent waits for it.
  core.keyGate = new Promise((resolve) => { setTimeout(resolve, 0); });
  core.onKey = () => { sandbox.clock.now = 9000; };
  const logged: Array<string> = [];
  const info = console.info;
  console.info = (message: string) => { logged.push(message); };
  try {
    const runner = new ContainerRunner({ sandbox, core: () => core, nowMs: () => sandbox.clock.now });
    const events: Array<RunnerEvent> = [];
    assert.equal(await runner.run(input({ savePublish: keep([]) }), async (event) => { events.push(event); }, new AbortController().signal), "completed");
    const timing = {
      instance: "standard-1", coldStart: true,
      ms: {
        grant: 0, grantSteps: { lookup: 120, stale: 60, reserve: 700, github: 650 }, key: 9000, warmCheck: 50, start: 300, ready: 4700,
        clone: 2500, setup: 0, firstOutput: 7000, agent: 12_000, commit: 600, total: 21_600,
      },
    };
    assert.deepEqual(events.at(-1)?.payload.timing, timing);
    assert.equal(logged.length, 1);
    assert.deepEqual(JSON.parse(logged[0] ?? ""), { event: "code_run_timing", sessionId: SESSION, runId: core.settled[0]?.runId, ...timing });
    assert.ok(!logged[0]?.includes(OR_KEY) && !logged[0]?.includes(GH_TOKEN) && !logged[0]?.includes("Rename"));
    assert.equal(core.settled[0]?.instance, "standard-1");

    // A warm container has no start or ready phase; a failed run keeps its timing on the error event.
    logged.length = 0;
    const warm = new FakeSandbox(async function* () {
      warm.clock.now += 900;
      yield step(1, 1);
    });
    warm.marked = true;
    warm.agentExit = 2;
    warm.cloneMs = 400;
    const failed: Array<RunnerEvent> = [];
    const outcome = await new ContainerRunner({ sandbox: warm, core: () => new FakeCore(), nowMs: () => warm.clock.now })
      .run(input(), async (event) => { failed.push(event); }, new AbortController().signal);
    assert.equal(outcome, "failed");
    assert.equal(failed.at(-1)?.payload.code, "AGENT_FAILED");
    assert.deepEqual(failed.at(-1)?.payload.timing, {
      instance: "standard-1", coldStart: false,
      ms: { grant: 0, grantSteps: null, key: 0, warmCheck: 0, start: null, ready: null, clone: 400, setup: 0, firstOutput: null, agent: 900, commit: null, total: 1300 },
    });
    assert.equal(logged.length, 1);
  } finally {
    console.info = info;
  }
});

test("CODE_INSTANCE picks a size core bills; anything else falls back to standard-1", async () => {
  assert.equal(instanceOf("standard-1"), "standard-1");
  assert.equal(instanceOf(" standard-2 "), "standard-2");
  for (const value of [undefined, "", "standard-3", "lite", "Standard-2 ", "Standard-1", "huge"]) {assert.equal(instanceOf(value), "standard-1");}

  let now = 1000;
  const starts: Array<string> = [];
  let probes = 0;
  const container: ContainerLike = {
    running: false,
    images: { agent: "registry/agent:1" },
    start(options) {
      starts.push(options.instance);
      now += 40;
    },
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttps: async () => undefined,
    interceptAllOutboundHttp: async () => undefined,
    exec: async () => {
      probes += 1;
      now += 1500;
      return { stdout: null, exitCode: Promise.resolve(probes < 3 ? 1 : 0), kill: () => undefined };
    },
  };
  const sandbox = containerSandbox(container, instanceOf("standard-1"), () => now);
  assert.equal(sandbox.instance, "standard-1");
  const signal = new AbortController().signal;
  assert.deepEqual(await sandbox.ready(signal, { sessionId: "s-1", reason: "run" }), { startMs: 40, readyMs: now - 1040 });
  assert.deepEqual(starts, ["standard-1"]);
  assert.equal(probes, 3);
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
  assert.equal(cancelled.status, 202);
  const cancelledBody: { data: { status: string; outcome: string | null; endedAt: string | null } } = await cancelled.json();
  assert.equal(cancelledBody.data.status, "idle");
  assert.equal(cancelledBody.data.outcome, "cancelled");
  assert.equal(cancelledBody.data.endedAt, AT);
  assert.equal((await store.getSession(id))?.status, "idle");
  await until(() => core.settled.length === 1);
  assert.ok(sandbox.killed >= 1);
  assert.equal(core.started[0]?.model, "anthropic/claude-haiku-5-5");
});

const approve = (rt: SessionRuntime, session: string, key: string): Promise<Response> => post(rt, "/publish/approve", session, JSON.stringify({ idempotencyKey: key }));

test("through the session runtime: a publish pushed with the user's token is stored and shown as the user's", async () => {
  const store = new MemoryStore();
  const core = new FakeCore();
  core.pushAs = "user";
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox: new FakeSandbox([text("Done."), step(1, 1)]), core: () => core }), () => new Date(AT), { secret: "s", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, new MemoryBucket());
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "add a test" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  const approved = await approve(rt, id, "key-1");
  const body: { data: { status: string; publishedAs: string | null } } = await approved.json();
  assert.deepEqual([body.data.status, body.data.publishedAs], ["PUBLISHED", "user"]);
  assert.equal((await store.getPublish(id))?.publishedAs, "user");
  assert.equal(JSON.stringify(body).includes(USER_TOKEN), false);
});

test("through the session runtime: a run leaves a pending publish; approve pushes it and stores the pull request", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  const sandbox = new FakeSandbox([text("Added the test."), step(10, 5)]);
  const core = new FakeCore();
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), { secret: "s", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, bucket);
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "add a test", model: "openai/gpt-6-luna" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  const messages = await store.listMessages(id);
  assert.equal(messages.at(-1)?.body, "Added the test.");
  const pending = await store.getPublish(id);
  assert.equal(pending?.status, "PENDING");
  assert.equal(pending?.summary, "Added the test.");
  const key = pending?.objectKey ?? "";
  assert.equal(key, `publishes/${USER}/${id}/${pending?.id}.bundle`);
  assert.equal(new TextDecoder().decode(bucket.objects.get(key)?.bytes), "bundle-1");
  assert.equal((await store.getSession(id))?.prUrl, null);
  assert.equal(sandbox.execs.some((exec) => exec.argv[1] === "push"), false);

  const approved = await approve(rt, id, "key-1");
  assert.equal(approved.status, 200);
  const body: { data: { status: string; pullRequest: { number: number; url: string } | null; publishedAs: string | null } } = await approved.json();
  assert.equal(body.data.status, "PUBLISHED");
  assert.deepEqual(body.data.pullRequest, { number: 7, url: "https://github.com/ada/app/pull/7" });
  assert.equal(body.data.publishedAs, "app");
  assert.equal((await store.getPublish(id))?.publishedAs, "app");
  assert.equal((await store.getSession(id))?.prUrl, "https://github.com/ada/app/pull/7");
  assert.equal(sandbox.execs.filter((exec) => exec.argv[1] === "push").length, 1);
  assert.deepEqual(await store.pendingPurges(10, "9999"), [key]);
  const retried = await approve(rt, id, "key-1");
  assert.equal(retried.status, 200);
  assert.equal(sandbox.execs.filter((exec) => exec.argv[1] === "push").length, 1);
  const other = await approve(rt, id, "key-2");
  assert.equal(other.status, 409);
});

test("through the session runtime: a published project is posted to core once, and a core failure still returns 200", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  const sandbox = new FakeSandbox([text("Added the test."), step(10, 5)]);
  const core = new FakeCore();
  const calls: Array<{ path: string; body: JsonObject }> = [];
  let fail = false;
  const binding = {
    fetch: async (request: Request): Promise<Response> => {
      const parsed: unknown = JSON.parse(await request.text());
      calls.push({ path: new URL(request.url).pathname, body: isJsonObject(parsed) ? parsed : {} });
      return fail
        ? new Response(JSON.stringify({ error: { code: "NOPE", message: "no" } }), { status: 500 })
        : new Response(JSON.stringify({ data: { evidenceId: "e", approvalId: null } }), { status: 201 });
    },
  };
  const tools = { secret: "test-secret", origin: "", binding, fetchImpl: fetch, nowMs: () => 0 };
  const tasks: Array<Promise<unknown>> = [];
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), tools, (task) => tasks.push(task), bucket);
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "add a test" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  // The row of the publish took its bundle off the purge queue.
  assert.deepEqual(await store.pendingPurges(10, "9999"), []);
  const approved = await approve(rt, id, "key-1");
  assert.equal(approved.status, 200);
  await Promise.all(tasks);
  const publishedCalls = () => calls.filter((call) => call.path.endsWith("/published"));
  assert.equal(publishedCalls().length, 1);
  const published = await store.getPublish(id);
  assert.ok(published);
  assert.deepEqual(publishedCalls()[0], {
    path: `/api/v1/internal/code-sessions/${id}/published`,
    body: {
      userId: USER,
      sessionId: id,
      publishId: published.id,
      repo: published.repo,
      prUrl: published.prUrl,
      title: published.title,
      summary: published.summary,
      files: published.files.map((file) => file.path).slice(0, 20),
    },
  });

  fail = true;
  const otherTasks: Array<Promise<unknown>> = [];
  const other = new SessionRuntime(store, new ContainerRunner({ sandbox: new FakeSandbox([text("Done."), step(1, 1)]), core: () => core }), () => new Date(AT), tools, (task) => otherTasks.push(task), new MemoryBucket());
  const otherId = await liveSession(store);
  await post(other, "/start", otherId, JSON.stringify({ text: "add a test" }));
  await until(async () => (await store.getSession(otherId))?.status === "completed");
  const failed = await approve(other, otherId, "key-2");
  assert.equal(failed.status, 200);
  await Promise.all(otherTasks);
  const otherCalls = calls.filter((call) => call.path.endsWith("/published"));
  assert.equal(otherCalls.length, 2);
  assert.equal(otherCalls[1].path, `/api/v1/internal/code-sessions/${otherId}/published`);

  fail = false;
  assert.equal((await approve(other, otherId, "key-2")).status, 200);
  await Promise.all(otherTasks);
  const told = calls.filter((call) => call.path.endsWith("/published"));
  assert.equal(told.length, 3);
  assert.deepEqual(told[2], told[1]);
});

test("through the session runtime: discard drops the commits; the next run starts without them", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  const sandbox = new FakeSandbox([text("x"), step(1, 1)]);
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => new FakeCore() }), () => new Date(AT), { secret: "s", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, bucket);
  const id = await liveSession(store);
  assert.equal((await post(rt, "/publish/discard", id)).status, 404);
  await post(rt, "/start", id, JSON.stringify({ text: "first" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  await post(rt, "/start", id, JSON.stringify({ text: "second" }));
  await until(async () => (await store.getSession(id))?.status === "completed" && sandbox.execs.filter((exec) => exec.argv[0] === "opencode").length === 2);
  const bundles = sandbox.execs.filter((exec) => exec.argv[0] === "node" && (exec.argv[2] ?? "").includes("pending.bundle"));
  assert.equal(bundles[0]?.options.stdin, "");
  assert.equal(bundles[1]?.options.stdin, btoa("bundle-1"));
  const discarded = await post(rt, "/publish/discard", id);
  assert.equal(discarded.status, 200);
  assert.equal((await store.getPublish(id))?.status, "DISCARDED");
  assert.equal((await store.getPublish(id))?.objectKey, null);
  assert.equal((await post(rt, "/publish/discard", id)).status, 409);
  assert.equal((await approve(rt, id, "k")).status, 409);
});

test("through the session runtime: a failed push marks the publish FAILED and approve can be retried", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  const sandbox = new FakeSandbox([text("x"), step(1, 1)]);
  const core = new FakeCore();
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), { secret: "s", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, bucket);
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "first" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  core.failPush = new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub first");
  const unconnected = await approve(rt, id, "k");
  assert.equal(unconnected.status, 409);
  assert.equal((await store.getPublish(id))?.status, "PENDING");
  core.failPush = null;
  sandbox.pushExit = 1;
  const failed = await approve(rt, id, "k");
  assert.equal(failed.status, 502);
  const failedBody: { error: { code: string } } = await failed.json();
  assert.equal(failedBody.error.code, "GITHUB_PUSH_FAILED");
  assert.equal((await store.getPublish(id))?.status, "FAILED");
  assert.equal((await store.getPublish(id))?.error?.code, "PUSH_FAILED");
  sandbox.pushExit = 0;
  assert.equal((await approve(rt, id, "k")).status, 200);
  assert.equal(presentPublish((await store.getPublish(id)) ?? PUBLISH).status, "PUBLISHED");
});

test("through the session runtime: a database error during the push stores and returns only its SQLSTATE", async () => {
  const store = new MemoryStore();
  const bucket = new MemoryBucket();
  const sandbox = new FakeSandbox([text("x"), step(1, 1)]);
  const core = new FakeCore();
  const rt = new SessionRuntime(store, new ContainerRunner({ sandbox, core: () => core }), () => new Date(AT), { secret: "test-secret", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, bucket);
  const id = await liveSession(store);
  await post(rt, "/start", id, JSON.stringify({ text: "first" }));
  await until(async () => (await store.getSession(id))?.status === "completed");
  core.failPush = Object.assign(
    new Error('duplicate key value violates unique constraint "users_email_key" Key (email)=(someone@example.com)'),
    { code: "23505", constraint: "users_email_key", table: "users" },
  );
  const failed = await approve(rt, id, "k");
  assert.equal(failed.status, 502);
  const failedBody: { error: { code: string; message: string } } = await failed.json();
  assert.equal(failedBody.error.code, "GITHUB_PUSH_FAILED");
  assert.equal(failedBody.error.message, "database error");
  assert.equal(JSON.stringify(failedBody).includes("someone@example.com"), false);
  const stored = await store.getPublish(id);
  assert.deepEqual(stored?.error, { code: "DATABASE_ERROR", message: "database error" });
  assert.equal(JSON.stringify(stored ?? null).includes("someone@example.com"), false);
});

test("with a repository the agent gets push-action; what it proposed becomes pending actions, scrubbed, after the run", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(10, 10)]);
  sandbox.proposals = [
    line({ type: "issue", title: "Flaky test", body: `seen with ${OR_KEY} and ${GH_TOKEN}`, target: null }),
    line({ type: "merge", title: null, body: null, target: null }),
    line({ type: "comment", title: null, body: "LGTM", target: { kind: "pull_request", number: 7 } }),
    line({ type: "comment", title: null, body: "LGTM", target: { kind: "pull_request", number: 7 } }),
    "not json",
    line({ type: "deploy", title: "x" }),
  ];
  const drafts: Array<ActionDraft> = [];
  const actions: Array<Action> = [];
  const proposeAction = (draft: ActionDraft): Promise<Proposal> => {
    drafts.push(draft);
    if (draft.type === "merge") {return Promise.resolve({ refused: "PR_NOT_FROM_SESSION" });}
    const repeat = actions.find((action) => action.type === draft.type && action.body === draft.body);
    if (repeat) {return Promise.resolve({ action: repeat, created: false });}
    const action: Action = {
      id: `act-${actions.length + 1}`, sessionId: SESSION, type: draft.type, status: "PENDING", repo: "ada/app",
      target: draft.target ? { ...draft.target, url: `https://github.com/ada/app/pull/${draft.target.number}` } : { kind: "repo", number: null, url: null },
      title: draft.title, body: draft.body, merge: null, result: null, actedAs: null, error: null, idempotencyKey: null, createdAt: "2026-12-16T00:00:00.000Z", decidedAt: null,
    };
    actions.push(action);
    return Promise.resolve({ action, created: true });
  };
  const logged: Array<string> = [];
  const original = console.error;
  console.error = (...args: Array<unknown>) => { logged.push(args.map(String).join(" ")); };
  let result;
  try {
    result = await run(sandbox, new FakeCore(), { proposeAction });
  } finally {
    console.error = original;
  }
  const { outcome, events } = result;
  assert.equal(outcome, "completed");
  assert.deepEqual(drafts.map((draft) => draft.type), ["issue", "merge", "comment", "comment"]);
  assert.equal(drafts[0]?.body, "seen with [redacted] and [redacted]");
  const pending = events.filter((event) => event.kind === "action_pending").map((event) => event.payload);
  assert.deepEqual(pending, [
    { actionId: "act-1", actionType: "issue", repo: "ada/app", target: { kind: "repo", number: null, url: null }, title: "Flaky test" },
    { actionId: "act-2", actionType: "comment", repo: "ada/app", target: { kind: "pull_request", number: 7, url: "https://github.com/ada/app/pull/7" }, title: null },
  ]);
  assert.ok(events.some((event) => event.kind === "status" && event.payload.phase === "action_refused" && event.payload.code === "PR_NOT_FROM_SESSION"));
  const kinds = events.map((event) => event.kind);
  assert.ok(kinds.indexOf("action_pending") < kinds.indexOf("done"), "proposals are shown before the run ends");

  // The tool is installed before the agent starts, reaches the agent through PATH, and carries no secret.
  const install = sandbox.execs.find((exec) => exec.argv[0] === "node" && String(exec.options.stdin ?? "").includes("push-action"));
  assert.ok(install, "push-action is installed");
  assert.deepEqual(JSON.parse(String(install.options.stdin)), { tool: PUSH_ACTION, rules: `${replyRules(true)}\n${ACTION_RULES}` });
  assert.ok(sandbox.execs.indexOf(install) < sandbox.execs.findIndex((exec) => exec.argv[0] === "opencode"));
  const agentEnv = sandbox.envOf("opencode");
  assert.ok(agentEnv.PATH?.startsWith("/workspace/.push/bin:"));
  const everything = JSON.stringify({ events, stdin: sandbox.execs.map((exec) => exec.options.stdin ?? ""), agentEnv: { ...agentEnv, OPENROUTER_API_KEY: "" }, logged });
  for (const secret of [GH_TOKEN, USER_TOKEN]) {assert.ok(!everything.includes(secret), "a GitHub token reached the agent, an event or a log");}
  assert.ok(!JSON.stringify(events).includes(OR_KEY));
});

test("without a repository push-action is installed off PATH and no proposals are read", async () => {
  const sandbox = new FakeSandbox([text("Done.")]);
  sandbox.proposals = [line({ type: "issue", title: "x", body: null, target: null })];
  const drafts: Array<ActionDraft> = [];
  const { outcome, events } = await run(sandbox, new FakeCore(), { repoFullName: null, proposeAction: (draft) => { drafts.push(draft); return Promise.resolve({ refused: "REPO_REQUIRED" }); } });
  assert.equal(outcome, "completed");
  assert.deepEqual(drafts, []);
  assert.ok(!events.some((event) => event.kind === "action_pending"));
  assert.ok(sandbox.execs.some((exec) => String(exec.options.stdin ?? "").includes("push-action")), "push-action is installed");
  assert.ok(!sandbox.envOf("opencode").PATH?.includes(".push/bin"));
});

test("without a repository the agent still gets the reply rules in AGENTS.md", async () => {
  const sandbox = new FakeSandbox([text("Done.")]);
  const { outcome } = await run(sandbox, new FakeCore(), { repoFullName: null });
  assert.equal(outcome, "completed");
  const install = sandbox.execs.find((exec) => exec.argv[0] === "node" && exec.argv.join(" ").includes("AGENTS.md"));
  assert.ok(install, "AGENTS.md is written");
  assert.deepEqual(JSON.parse(String(install.options.stdin)), { tool: PUSH_ACTION, rules: replyRules(true) });
});

test("a Korean prompt keeps the Korean reply rules", async () => {
  const sandbox = new FakeSandbox([text("Done.")]);
  const { outcome } = await run(sandbox, new FakeCore(), { repoFullName: null, prompt: "플래그 이름을 바꿔 줘" });
  assert.equal(outcome, "completed");
  const install = sandbox.execs.find((exec) => exec.argv[0] === "node" && exec.argv.join(" ").includes("AGENTS.md"));
  assert.ok(install, "AGENTS.md is written");
  assert.deepEqual(JSON.parse(String(install.options.stdin)), { tool: PUSH_ACTION, rules: replyRules(false) });
});

test("proposal lines become drafts only when push-action could have written them", () => {
  assert.deepEqual(actionDraftOf(line({ type: "comment", title: null, body: "x", target: { kind: "issue", number: 3 } })), { type: "comment", title: null, body: "x", target: { kind: "issue", number: 3 } });
  assert.equal(actionDraftOf(line({ type: "comment", body: "x", target: { kind: "repo", number: 3 } })), null);
  assert.equal(actionDraftOf(line({ type: "comment", body: "x", target: { kind: "issue", number: -1 } })), null);
  assert.equal(actionDraftOf("[]"), null);
});

test("core's start answer gives the run its repository token and only the numbers of its step timing; key asks for the run's key", async () => {
  const sent: Array<{ path: string; body: string }> = [];
  let keyAnswer: JsonObject = { runId: "r", openrouterKey: OR_KEY, timingMs: { key: 2500 } };
  const binding = {
    fetch: async (request: Request) => {
      sent.push({ path: new URL(request.url).pathname, body: await request.text() });
      if (request.url.endsWith("/key")) {return Response.json({ data: keyAnswer }, { status: 201 });}
      return Response.json({ data: {
        runId: "r", reservedMicro: "15000000", githubToken: GH_TOKEN, timingMs: { lookup: 80, github: 640, note: OR_KEY, bad: null },
      } }, { status: 201 });
    },
  };
  const core = coreRuns({ secret: "s".repeat(32), origin: "", binding, fetchImpl: fetch, nowMs: () => 0 }, USER);
  const grant = await core.start({ runId: "r", sessionId: SESSION, model: "anthropic/claude-sonnet-5-5", repoFullName: "ada/app", ownKey: false, instance: "standard-1" });
  assert.deepEqual(grant, { githubToken: GH_TOKEN, purchasedCredits: false, timing: { lookup: 80, github: 640 } });
  assert.equal(await core.key("r"), OR_KEY);
  assert.deepEqual(sent.map((item) => item.path), ["/api/v1/internal/code-runs", "/api/v1/internal/code-runs/r/key"]);
  assert.equal(sent[1]?.body, "{}");
  // An answer without a key fails the run: it never runs keyless.
  keyAnswer = { runId: "r" };
  await assert.rejects(core.key("r"), (error: unknown) => error instanceof HttpError && error.code === "RUN_START_FAILED");
});

test("core settle sends waive only for a run that ended without a reply", async () => {
  const sent: Array<string> = [];
  const binding = {
    fetch: async (request: Request) => {
      sent.push(await request.text());
      return Response.json({ data: {} });
    },
  };
  const core = coreRuns({ secret: "test-secret", origin: "", binding, fetchImpl: fetch, nowMs: () => 0 }, USER);
  const usage = { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 };
  await core.settle("r", usage, "standard-1");
  await core.settle("r", usage, "standard-1", true);
  await core.settle("r", usage, "standard-1", false, true);
  assert.deepEqual(sent.map((body) => JSON.parse(body) as unknown), [
    { usage, instance: "standard-1" },
    { usage, instance: "standard-1", waive: true },
    { usage, instance: "standard-1", keyRefused: true },
  ]);
});

/** A checkpoint store that remembers what was done to it. */
class FakeCheckpoints implements CheckpointStore {
  puts: Array<{ bytes: Uint8Array; parent: string }> = [];
  cleared = 0;
  stored: StoredCheckpoint | null;
  constructor(stored: StoredCheckpoint | null = null) { this.stored = stored; }
  get() { return Promise.resolve(this.stored); }
  put(bytes: Uint8Array, meta: { parent: string }) { this.puts.push({ bytes, parent: meta.parent }); return Promise.resolve(); }
  clear() { this.cleared += 1; this.stored = null; return Promise.resolve(); }
}

const FAST = { debounceMs: 0, everyMs: 1_000_000, finalMs: 5000 };
const runCp = (sandbox: FakeSandbox, store: FakeCheckpoints, timing = FAST, signal = new AbortController().signal, over: Partial<RunInput> = {}) => {
  const events: Array<RunnerEvent> = [];
  const runner = new ContainerRunner({ sandbox, core: () => new FakeCore(), limits: { wallMs: 60_000, silentMs: 60_000 }, checkpoint: timing });
  const outcome = runner.run(input({ savePublish: keep([]), checkpoint: store, ...over }), async (event) => { events.push(event); }, signal);
  return { outcome, events };
};
const edit = tool("edit", { filePath: "src/app.ts" });

test("a checkpoint is taken after a file-changing tool, stored with its parent, and a read tool takes none", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([tool("read", { filePath: "a" }), edit, text("ok"), step(1, 1)]);
  const { outcome } = runCp(sandbox, store);
  assert.equal(await outcome, "completed");
  assert.equal(sandbox.checkpoints, 1);
  assert.equal(store.puts.length, 1);
  assert.equal(store.puts[0]?.parent, "c0ffee1");
  assert.equal(new TextDecoder().decode(store.puts[0]?.bytes), "bundle-1");
  const script = sandbox.execs.find((exec) => (exec.argv[2] ?? "").includes("push-checkpoint.index"))?.argv[2] ?? "";
  assert.match(script, /git add -A/);
  assert.match(script, /GIT_INDEX_FILE/);
  assert.equal(script.includes("--all"), false);
});

test("checkpoints are debounced: a burst of edits takes one", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, edit, edit, tool("bash", { command: "ls" }), step(1, 1)]);
  const { outcome } = runCp(sandbox, store, { debounceMs: 1_000_000, everyMs: 1_000_000, finalMs: 5000 });
  assert.equal(await outcome, "completed");
  assert.equal(sandbox.checkpoints, 1);
});

test("an edit during a checkpoint is taken after it, and an unchanged tree is not uploaded again", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox(async function* () {
    yield edit;
    yield edit;
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    yield edit;
    yield step(1, 1);
  });
  sandbox.checkpointStable = true;
  const { outcome } = runCp(sandbox, store);
  assert.equal(await outcome, "completed");
  assert.ok(sandbox.checkpoints >= 2);
  assert.equal(store.puts.length, 1);
});

test("a failing checkpoint only logs: the run still completes", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, step(1, 1)]);
  sandbox.checkpointFails = true;
  const errors: Array<string> = [];
  const original = console.error;
  console.error = (message: string) => { errors.push(String(message)); };
  try {
    const { outcome, events } = runCp(sandbox, store);
    assert.equal(await outcome, "completed");
    assert.equal(events.at(-1)?.kind, "done");
  } finally {
    console.error = original;
  }
  assert.equal(store.puts.length, 0);
  assert.ok(errors.some((message) => message.includes("code checkpoint failed: CHECKPOINT_FAILED")));
  assert.equal(errors.some((message) => message.includes("checkpoint broke")), false);
});

test("a scratch run takes no checkpoint", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, step(1, 1)]);
  const { outcome } = runCp(sandbox, store, FAST, undefined, { repoFullName: null });
  assert.equal(await outcome, "completed");
  assert.equal(sandbox.checkpoints, 0);
});

test("a checkpoint taken on the current HEAD is restored as uncommitted work, then cleared when the run completes", async () => {
  const store = new FakeCheckpoints({ bytes: new TextEncoder().encode("ckpt"), parent: "c0ffee1", createdAt: "2026-12-16T01:00:00.000Z" });
  const sandbox = new FakeSandbox([step(1, 1)]);
  const { outcome, events } = runCp(sandbox, store);
  assert.equal(await outcome, "completed");
  const restore = sandbox.execs.findIndex((exec) => (exec.argv[2] ?? "").includes("reset --quiet --mixed"));
  assert.ok(restore > sandbox.execs.findIndex((exec) => (exec.argv[2] ?? "").includes("git clone")));
  assert.equal(sandbox.execs[restore]?.options.env?.PUSH_PARENT, "c0ffee1");
  const placed = sandbox.execs.find((exec) => exec.argv[0] === "node" && (exec.argv[2] ?? "").includes("checkpoint.bundle"));
  assert.equal(placed?.options.stdin, btoa("ckpt"));
  const restored = events.find((event) => event.payload.phase === "restored");
  assert.equal(restored?.payload.at, "2026-12-16T01:00:00.000Z");
  assert.ok(events.findIndex((event) => event.payload.phase === "restored") < events.findIndex((event) => event.kind === "done"));
  assert.equal(store.cleared, 1);
});

test("a checkpoint the restore script refuses is deleted; the run starts clean", async () => {
  const store = new FakeCheckpoints({ bytes: new TextEncoder().encode("ckpt"), parent: "deadbee", createdAt: "x" });
  const sandbox = new FakeSandbox([step(1, 1), line({ type: "error", error: { name: "E", data: { message: "boom" } } })]);
  sandbox.agentExit = 1;
  sandbox.restoreRefused = true;
  const { outcome, events } = runCp(sandbox, store);
  assert.equal(await outcome, "failed");
  assert.equal(store.cleared, 1);
  assert.equal(events.some((event) => event.payload.phase === "restored"), false);
});

test("a restore that fails is logged and the run goes on; the checkpoint stays", async () => {
  const store = new FakeCheckpoints({ bytes: new TextEncoder().encode("ckpt"), parent: "c0ffee1", createdAt: "x" });
  const sandbox = new FakeSandbox([step(1, 1), line({ type: "error", error: { name: "E", data: { message: "boom" } } })]);
  sandbox.restoreExit = 1;
  sandbox.agentExit = 1;
  const original = console.error;
  console.error = () => undefined;
  try {
    const { outcome, events } = runCp(sandbox, store);
    assert.equal(await outcome, "failed");
    assert.equal(events.some((event) => event.payload.phase === "restored"), false);
    assert.ok(sandbox.execs.some((exec) => exec.argv[0] === "opencode"));
  } finally {
    console.error = original;
  }
  assert.equal(store.cleared, 0);
});

test("a failed run keeps the checkpoint", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, line({ type: "error", error: { name: "E", data: { message: "boom" } } })]);
  sandbox.agentExit = 1;
  const { outcome } = runCp(sandbox, store);
  assert.equal(await outcome, "failed");
  assert.equal(store.puts.length, 1);
  assert.equal(store.cleared, 0);
});

test("a cancelled run keeps the checkpoint", async () => {
  const store = new FakeCheckpoints();
  const ac = new AbortController();
  const sandbox = new FakeSandbox(async function* (signal) {
    yield edit;
    await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
  });
  const { outcome } = runCp(sandbox, store, FAST, ac.signal);
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  ac.abort();
  assert.equal(await outcome, "cancelled");
  assert.equal(store.puts.length, 1);
  assert.equal(store.cleared, 0);
});

test("the bucket checkpoint is one object per session with its parent and time as metadata", async () => {
  const bucket = new MemoryBucket();
  const store = bucketCheckpoint(bucket, SESSION, () => new Date("2026-12-16T02:00:00.000Z"));
  assert.equal(await store.get(), null);
  await store.put(new TextEncoder().encode("one"), { parent: "aaa" });
  await store.put(new TextEncoder().encode("two"), { parent: "bbb" });
  assert.deepEqual([...bucket.objects.keys()], [`checkpoints/${SESSION}`]);
  const got = await store.get();
  assert.equal(new TextDecoder().decode(got?.bytes), "two");
  assert.equal(got?.parent, "bbb");
  assert.equal(got?.createdAt, "2026-12-16T02:00:00.000Z");
  await store.clear();
  assert.equal(await store.get(), null);
});

test("a run whose publish cannot be staged keeps the checkpoint", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, step(1, 1)]);
  const { outcome, events } = runCp(sandbox, store, FAST, undefined, { savePublish: () => Promise.reject(new Error("r2 down")) });
  assert.equal(await outcome, "failed");
  assert.equal(events.at(-1)?.kind, "error");
  assert.equal(store.cleared, 0);
});

test("a failed run takes one last checkpoint of what changed since the last one", async () => {
  const store = new FakeCheckpoints();
  const sandbox = new FakeSandbox([edit, edit, line({ type: "error", error: { name: "E", data: { message: "boom" } } })]);
  sandbox.agentExit = 1;
  const { outcome } = runCp(sandbox, store, { debounceMs: 1_000_000, everyMs: 1_000_000, finalMs: 5000 });
  assert.equal(await outcome, "failed");
  assert.equal(sandbox.checkpoints, 2);
  assert.equal(store.puts.length, 2);
});

test("a cancelled run takes the last checkpoint under its own signal, not the aborted run's", async () => {
  const store = new FakeCheckpoints();
  const ac = new AbortController();
  const sandbox = new FakeSandbox(async function* (signal) {
    yield edit;
    yield edit;
    await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
  });
  const { outcome } = runCp(sandbox, store, { debounceMs: 1_000_000, everyMs: 1_000_000, finalMs: 5000 }, ac.signal);
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  ac.abort();
  assert.equal(await outcome, "cancelled");
  assert.equal(store.puts.length, 2);
  const taken = sandbox.execs.filter((exec) => (exec.argv[2] ?? "").includes("push-checkpoint.index"));
  assert.equal(taken.length, 2);
  assert.equal(taken[1]?.options.signal?.aborted, false);
  assert.equal(store.cleared, 0);
});

test("a final checkpoint that fails (container gone) only logs; the run still ends cancelled", async () => {
  const store = new FakeCheckpoints();
  const ac = new AbortController();
  const sandbox = new FakeSandbox(async function* (signal) {
    yield edit;
    await new Promise<void>((resolve) => { signal.addEventListener("abort", () => { resolve(); }, { once: true }); });
  });
  sandbox.checkpointFails = true;
  const original = console.error;
  console.error = () => undefined;
  try {
    const { outcome } = runCp(sandbox, store, FAST, ac.signal);
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    ac.abort();
    assert.equal(await outcome, "cancelled");
  } finally {
    console.error = original;
  }
  assert.equal(store.puts.length, 0);
});

/** The checkpoint and restore scripts against real git, with the bundle file moved into a temp folder. */
function gitSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "ckpt-"));
  const bundle = path.join(dir, "ckpt.bundle");
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: Array<string>): string => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  const sh = (script: string, extra: Record<string, string> = {}): string =>
    execFileSync("bash", ["-c", script.replaceAll(CHECKPOINT_FILE, bundle)], { cwd: repo, env: { ...env, ...extra }, encoding: "utf8" });
  const write = (name: string, body: string): void => { writeFileSync(path.join(repo, name), body); };
  git("init", "-q");
  return { dir, git, sh, write };
}

test("scripts: a checkpoint holds edits and new files but not ignored ones, and the agent's own index stays as it was", () => {
  const { dir, git, sh, write } = gitSandbox();
  try {
    write(".gitignore", "node_modules\n");
    write("a.txt", "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
    write("a.txt", "two\n");
    write("new.txt", "n\n");
    mkdirSync(path.join(dir, "repo", "node_modules"));
    write("node_modules/x", "x");
    const before = git("status", "--short");
    const out = sh(CHECKPOINT);
    assert.equal(git("status", "--short"), before);
    assert.match(out, /parent=[0-9a-f]{40}/);
    const files = git("ls-tree", "-r", "--name-only", "refs/push/checkpoint").split("\n");
    assert.deepEqual(files.sort(), [".gitignore", "a.txt", "new.txt"]);
    assert.equal(git("rev-list", "--count", "HEAD"), "1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts: restore brings back edits on the same HEAD, and the agent's own commits when HEAD is behind the checkpoint's parent", () => {
  const { dir, git, sh, write } = gitSandbox();
  try {
    write("a.txt", "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const first = git("rev-parse", "HEAD");
    write("b.txt", "agent commit\n");
    git("add", "-A");
    git("commit", "-qm", "agent");
    const second = git("rev-parse", "HEAD");
    write("a.txt", "edited\n");
    write("c.txt", "new\n");
    const parent = /parent=(\w+)/.exec(sh(CHECKPOINT))?.[1] ?? "";
    assert.equal(parent, second);
    // The next run's checkout: the agent's commit is gone (HEAD is the older one).
    git("reset", "-q", "--hard", first);
    git("clean", "-fdq");
    const out = sh(RESTORE, { PUSH_HEAD: first, PUSH_PARENT: parent });
    assert.match(out, /restored=1/);
    assert.equal(git("rev-parse", "HEAD"), second);
    assert.equal(readFileSync(path.join(dir, "repo", "a.txt"), "utf8"), "edited\n");
    assert.equal(readFileSync(path.join(dir, "repo", "c.txt"), "utf8"), "new\n");
    assert.match(git("status", "--short"), /M a\.txt/);
    assert.match(git("status", "--short"), /\?\? c\.txt/);
    // The same HEAD as the parent restores too.
    git("reset", "-q", "--hard", second);
    git("clean", "-fdq");
    assert.match(sh(RESTORE, { PUSH_HEAD: second, PUSH_PARENT: parent }), /restored=1/);
    assert.equal(readFileSync(path.join(dir, "repo", "c.txt"), "utf8"), "new\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripts: restore refuses a checkpoint whose parent does not lead on from HEAD, and leaves the checkout alone", () => {
  const { dir, git, sh, write } = gitSandbox();
  try {
    write("a.txt", "one\n");
    git("add", "-A");
    git("commit", "-qm", "first");
    const base = git("rev-parse", "HEAD");
    write("a.txt", "approved elsewhere\n");
    git("commit", "-qam", "side");
    const side = git("rev-parse", "HEAD");
    write("a.txt", "wip\n");
    const parent = /parent=(\w+)/.exec(sh(CHECKPOINT))?.[1] ?? "";
    assert.equal(parent, side);
    // The next run starts from a sibling of `side`, not an ancestor of it.
    git("checkout", "-q", "-f", "-B", "other", base);
    write("z.txt", "z\n");
    git("add", "-A");
    git("commit", "-qm", "sibling");
    const head = git("rev-parse", "HEAD");
    assert.match(sh(RESTORE, { PUSH_HEAD: head, PUSH_PARENT: parent }), /refused=1/);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(readFileSync(path.join(dir, "repo", "a.txt"), "utf8"), "one\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("through the session runtime: approving or discarding a publish deletes the session's checkpoint", async () => {
  for (const decision of ["approve", "discard"]) {
    const store = new MemoryStore();
    const bucket = new MemoryBucket();
    const rt = new SessionRuntime(store, new ContainerRunner({ sandbox: new FakeSandbox([text("x"), step(1, 1)]), core: () => new FakeCore() }), () => new Date(AT), { secret: "test-only", origin: "", fetchImpl: fetch, nowMs: () => 0 }, undefined, bucket);
    const id = await liveSession(store);
    await post(rt, "/start", id, JSON.stringify({ text: "first" }));
    await until(async () => (await store.getSession(id))?.status === "completed");
    await bucketCheckpoint(bucket, id, () => new Date(AT)).put(new TextEncoder().encode("ckpt"), { parent: "abc" });
    assert.equal(bucket.objects.has(`checkpoints/${id}`), true);
    const res = decision === "approve" ? await approve(rt, id, "k") : await post(rt, "/publish/discard", id);
    assert.equal(res.status, 200);
    assert.equal(bucket.objects.has(`checkpoints/${id}`), false);
  }
});

const proxyOf = (keys: Array<string>, fail = false): KeyProxy => ({
  async setKey(key) {
    keys.push(key);
    if (fail && key) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", `no CA for ${key}`);}
  },
  setOwnRun: async () => undefined,
});

test("key proxy on: the agent gets a dummy key and the CA env, the real key is set for the run and cleared after", async () => {
  const keys: Array<string> = [];
  const sandbox = new FakeSandbox([text(`key ${OR_KEY}`), step(1, 1)]);
  sandbox.keyProxy = proxyOf(keys);
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "completed");
  assert.deepEqual(keys, [OR_KEY, ""]);
  const env = sandbox.envOf("opencode");
  assert.equal(env.OPENROUTER_API_KEY, PROXIED_KEY);
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/cloudflare/certs/cloudflare-containers-ca.crt");
  assert.equal(env.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");
  for (const exec of sandbox.execs) {assert.ok(!JSON.stringify(exec.options.env ?? {}).includes(OR_KEY));}
  assert.ok(!JSON.stringify(events).includes(OR_KEY));
});

test("a normal proxied run never puts the real key in an exec env value", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  const { outcome } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "completed");
  const values = sandbox.execs.flatMap((exec) => Object.values(exec.options.env ?? {}));
  assert.equal(values.includes(OR_KEY), false);
});

test("key proxy on: a failed agent run still clears the key", async () => {
  const keys: Array<string> = [];
  const sandbox = new FakeSandbox([step(10, 1)]);
  sandbox.agentExit = 1;
  sandbox.keyProxy = proxyOf(keys);
  const { outcome } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "failed");
  assert.deepEqual(keys, [OR_KEY, ""]);
  assert.equal(sandbox.execs.some((exec) => JSON.stringify(exec.options.env ?? {}).includes(OR_KEY)), false);
});

test("key proxy on: a container that cannot use the proxy fails the run before the agent, and the key is cleared", async () => {
  const keys: Array<string> = [];
  const sandbox = new FakeSandbox([text("never")]);
  sandbox.keyProxy = proxyOf(keys, true);
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "failed");
  assert.deepEqual(keys, [OR_KEY, ""]);
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "opencode"), false);
  assert.equal(events.at(-1)?.payload.code, "KEY_PROXY_UNAVAILABLE");
  assert.ok(!JSON.stringify(events).includes(OR_KEY));
});

test("no key proxy: run fails KEY_PROXY_UNAVAILABLE and no exec env contains the real key", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  sandbox.keyProxy = undefined;
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "failed");
  assert.equal(events.at(-1)?.payload.code, "KEY_PROXY_UNAVAILABLE");
  assert.equal(sandbox.execs.some((exec) => exec.argv[0] === "opencode"), false);
  for (const exec of sandbox.execs) {
    assert.equal(Object.values(exec.options.env ?? {}).includes(OR_KEY), false);
  }
});

/** A container that records the intercepts and what runs as root. `caExit` is what the CA script exits with. */
function proxiedContainer(running: boolean, caExit: number) {
  const log: Array<string> = [];
  const container: ContainerLike = {
    running,
    images: { agent: "registry/agent:1" },
    start: () => { log.push("start"); },
    setInactivityTimeout: async () => undefined,
    interceptOutboundHttps: async (addr, binding) => { log.push(`intercept ${addr} ${JSON.stringify(binding)}`); },
    interceptAllOutboundHttp: async () => undefined,
    exec: async (argv, options) => {
      if (options?.user === "root") {log.push(`root ${argv.join(" ")}`);}
      return { stdout: null, exitCode: Promise.resolve(options?.user === "root" ? caExit : 0), kill: () => undefined };
    },
  };
  return { container, log };
}
const egressStub = (key: string) => ({ key, fetch: async () => new Response() });

test("sandbox with the key proxy: intercept with an empty key before start, then trust the CA as root", async () => {
  const { container, log } = proxiedContainer(false, 0);
  const sandbox = containerSandbox(container, "standard-1", Date.now, egressStub);
  await sandbox.ready(new AbortController().signal, { sessionId: "s-1", reason: "run" });
  assert.equal(log[0], 'intercept openrouter.ai {"key":""}');
  assert.equal(log[1], "start");
  assert.ok(log[2]?.startsWith("root sh -c ") && log[2].includes("update-ca-certificates"));
});

test("sandbox with the key proxy: setKey re-registers with the key and an empty key clears it", async () => {
  const { container, log } = proxiedContainer(true, 0);
  const sandbox = containerSandbox(container, "standard-1", Date.now, egressStub);
  await sandbox.keyProxy?.setKey(OR_KEY);
  await sandbox.keyProxy?.setKey("");
  assert.deepEqual(log.filter((item) => item.startsWith("intercept")), [`intercept openrouter.ai {"key":"${OR_KEY}"}`, 'intercept openrouter.ai {"key":""}']);
  assert.equal(log.filter((item) => item.startsWith("root")).length, 1);
});

test("sandbox with the key proxy: a warm container without the CA is a SandboxError", async () => {
  const { container } = proxiedContainer(true, 3);
  const sandbox = containerSandbox(container, "standard-1", Date.now, egressStub);
  await assert.rejects(() => sandbox.keyProxy?.setKey(OR_KEY) ?? Promise.resolve(), (error: unknown) => error instanceof SandboxError && error.code === "KEY_PROXY_UNAVAILABLE");
});

test("sandbox without the key proxy: no intercept and no root command", async () => {
  const { container, log } = proxiedContainer(false, 0);
  const sandbox = containerSandbox(container);
  await sandbox.ready(new AbortController().signal, { sessionId: "s-1", reason: "run" });
  assert.equal(sandbox.keyProxy, undefined);
  assert.deepEqual(log, ["start"]);
});

test("allowlist on: the agent and the clone get the CA env for every tool", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  sandbox.allowlist = true;
  await run(sandbox, new FakeCore());
  for (const env of [sandbox.envOf("opencode"), sandbox.envOf("bash")]) {
    assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/cloudflare/certs/cloudflare-containers-ca.crt");
    for (const name of ["SSL_CERT_FILE", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "PIP_CERT", "REQUESTS_CA_BUNDLE", "CARGO_HTTP_CAINFO"]) {
      assert.equal(env[name], "/etc/ssl/certs/ca-certificates.crt", name);
    }
  }
});

test("allowlist off: no CA env on the clone", async () => {
  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  await run(sandbox, new FakeCore());
  assert.equal(sandbox.envOf("bash").GIT_SSL_CAINFO, undefined);
  assert.equal(sandbox.envOf("opencode").PIP_CERT, undefined);
});

test("networkBlocked: one network_blocked status per distinct host per run, none between runs", async () => {
  const events: Array<RunnerEvent> = [];
  const made: Array<ContainerRunner> = [];
  const sandbox = new FakeSandbox(async function* () {
    await made[0]?.networkBlocked("evil.example");
    await made[0]?.networkBlocked("evil.example");
    await made[0]?.networkBlocked("other.example");
    await made[0]?.networkBlocked("bad host/../x");
    yield* [text("Done."), step(1, 1)];
  });
  const runner = new ContainerRunner({ sandbox, core: () => new FakeCore() });
  made.push(runner);
  await runner.run(input({ savePublish: keep([]), prompt: "이름을 바꿔 줘" }), async (event) => { events.push(event); }, new AbortController().signal);
  const blocked = events.filter((event) => event.payload.phase === "network_blocked");
  assert.deepEqual(blocked.map((event) => event.payload), [
    { phase: "network_blocked", host: "evil.example", message: "evil.example에 접속하지 못했어요. 허용된 주소가 아니에요." },
    { phase: "network_blocked", host: "other.example", message: "other.example에 접속하지 못했어요. 허용된 주소가 아니에요." },
  ]);
  assert.ok(blocked.every((event) => event.kind === "status"));
  await runner.networkBlocked("late.example");
  assert.equal(events.filter((event) => event.payload.phase === "network_blocked").length, 2);
});

test("networkBlocked speaks English when the prompt is English", async () => {
  const events: Array<RunnerEvent> = [];
  const made: Array<ContainerRunner> = [];
  const sandbox = new FakeSandbox(async function* () {
    await made[0]?.networkBlocked("evil.example");
    yield* [text("Done."), step(1, 1)];
  });
  const runner = new ContainerRunner({ sandbox, core: () => new FakeCore() });
  made.push(runner);
  await runner.run(input({ savePublish: keep([]), prompt: "Rename the old flag" }), async (event) => { events.push(event); }, new AbortController().signal);
  const blocked = events.flatMap((event) => (event.payload.phase === "network_blocked" ? [event.payload] : []));
  assert.deepEqual(blocked, [
    { phase: "network_blocked", host: "evil.example", message: "Couldn't reach evil.example. This address isn't allowed." },
  ]);
});

const answer = (status: number, body: string, headers: Record<string, string> = {}) => () => new Response(body, { status, headers });
const USER_KEY = "sk-ant-api03-PLANTEDMARK0123456789abcdef";

/** A sandbox whose agent makes its model calls through the real own-key proxy, as the container's intercept does. */
class OwnKeySandbox extends FakeSandbox {
  runs: Array<OwnRun | null> = [];
  openrouter: Array<string> = [];
  calls: Array<Request> = [];
  company: Array<() => Response> = [];
  statuses: Array<number> = [];
  coreKey: () => string = () => USER_KEY;
  runner: ContainerRunner | null = null;

  constructor(steps: number) {
    super([]);
    this.keyProxy = {
      setKey: async (key) => { this.openrouter.push(key); },
      setOwnRun: async (own) => { this.runs.push(own); },
    };
    const call = (): Promise<Response> => this.model();
    this.agent = async function* () {
      for (let i = 0; i < steps; i += 1) {
        const res = await call();
        if (!res.ok) {
          yield line({ type: "error", error: { name: "APIError", data: { message: await res.text() } } });
          return;
        }
        yield step(100, 10);
      }
      yield text("Done.");
    };
  }

  async model(): Promise<Response> {
    const res = await forwardOwnKey(new Request("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "x-api-key": this.envOf("opencode")[TOKEN_ENV] ?? "" }, body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    }), {
      run: this.runs.at(-1) ?? null,
      key: async () => this.coreKey(),
      stop: async (own, code, retryAfterSec) => { this.runner?.endOwnRun(code, { runId: own.runId, retryAfterSec }); },
      refuse: async () => new Response("refused", { status: 403 }),
      fetchImpl: async (request) => { this.calls.push(request); return (this.company.shift() ?? (() => new Response("data: ok")))(); },
      wait: async () => undefined,
    });
    this.statuses.push(res.status);
    return res;
  }
}

const ownRun = async (sandbox: OwnKeySandbox, core: FakeCore) => {
  const events: Array<RunnerEvent> = [];
  sandbox.runner = new ContainerRunner({ sandbox, core: () => core });
  const outcome = await sandbox.runner.run(input({ ownKey: true, savePublish: keep([]) }), async (event) => { events.push(event); }, new AbortController().signal);
  return { outcome, events, error: events.find((event) => event.kind === "error")?.payload };
};

test("a run on the user's own key never reaches OpenRouter and never asks for a key of ours", async (t) => {
  const logged: Array<unknown> = [];
  for (const name of ["info", "error", "log", "warn"] as const) {t.mock.method(console, name, (...args: Array<unknown>) => { logged.push(args); });}
  const [sandbox, core] = [new OwnKeySandbox(3), new FakeCore()];
  const { outcome, events } = await ownRun(sandbox, core);
  t.mock.restoreAll();
  assert.equal(outcome, "completed");
  // No key of ours: not asked for, not set in the OpenRouter proxy, and nothing in the container that could name OpenRouter.
  assert.deepEqual(core.calls, ["start", "settle"]);
  assert.deepEqual(sandbox.openrouter, []);
  const env = sandbox.envOf("opencode");
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(JSON.stringify(env).toLowerCase().includes("openrouter"), false);
  // Every call went to the company, with the user's key put in outside.
  assert.deepEqual(sandbox.calls.map((request) => [request.url, request.headers.get("x-api-key")]), Array.from({ length: 3 }, () => ["https://api.anthropic.com/v1/messages", USER_KEY]));
  assert.deepEqual([core.started[0]?.ownKey, core.started[0]?.instance], [true, "standard-1"]);
  assert.equal(core.settled[0]?.keyRefused, false);
  // The proxy knows the run while it goes, and nothing after it.
  assert.equal(sandbox.runs.length, 2);
  assert.equal(sandbox.runs[1], null);
  assert.equal(sandbox.runs[0]?.token, env[TOKEN_ENV]);
  // Neither the key nor its last 4 characters is in the container, an event or a log; the token is in no event and no log.
  const container = JSON.stringify(sandbox.execs);
  const outside = JSON.stringify([events, logged]);
  assert.equal(container.includes("PLANTEDMARK") || outside.includes("PLANTEDMARK"), false);
  assert.equal(outside.includes(env[TOKEN_ENV] ?? "none"), false);
});

test("the own-key config has the company and the run's model only, for the titles too", () => {
  for (const [company, model, id, npm] of [["ANTHROPIC", "anthropic/claude-opus-5-5", "claude-opus-5-5", "@ai-sdk/anthropic"], ["OPENAI", "openai/gpt-6.1-terra", "gpt-6.1-terra", "@ai-sdk/openai"]] as const) {
    const config: unknown = JSON.parse(ownKeyConfig(company, model));
    assert.ok(isJsonObject(config) && isJsonObject(config.provider) && isJsonObject(config.provider.push) && isJsonObject(config.provider.push.models));
    const { push } = config.provider;
    assert.deepEqual([config.model, config.small_model, config.enabled_providers, Object.keys(config.provider)], [`push/${id}`, `push/${id}`, ["push"], ["push"]]);
    assert.deepEqual([push.npm, Object.keys(config.provider.push.models)], [npm, [id]]);
  }
});

test("a refused key, no money, a rate limit and core's refusals end the run with their own code, once, without credits", async () => {
  const limit = answer(429, "rate_limit_error", { "retry-after": "3" });
  const cases: Array<{ company?: Array<() => Response>; core?: HttpError; code: string; details: JsonObject; calls: number; keyRefused?: boolean }> = [
    { company: [answer(401, `Incorrect API key provided: ${USER_KEY}`)], code: "CODE_KEY_REFUSED", details: {}, calls: 1, keyRefused: true },
    { company: [answer(403, "unsupported_country_region_territory")], code: "CODE_KEY_NOT_ALLOWED", details: {}, calls: 1 },
    { company: [answer(429, "insufficient_quota")], code: "CODE_KEY_NO_FUNDS", details: {}, calls: 1 },
    { company: [limit, limit], code: "CODE_KEY_RATE_LIMITED", details: { retryAfterSec: 3 }, calls: 2 },
    { core: new HttpError(429, "CODE_KEY_CALL_LIMIT", "x"), code: "CODE_KEY_CALL_LIMIT", details: {}, calls: 0 },
    { core: new HttpError(409, "CODE_KEY_DELETED", "x"), code: "CODE_KEY_DELETED", details: {}, calls: 0 },
    { core: new HttpError(403, "CONSENT_REQUIRED", "x"), code: "CONSENT_REQUIRED", details: {}, calls: 0 },
  ];
  for (const one of cases) {
    const [sandbox, core] = [new OwnKeySandbox(2), new FakeCore()];
    sandbox.company = one.company ?? [];
    const refusal = one.core;
    if (refusal) {sandbox.coreKey = () => { throw refusal; };}
    const { outcome, events, error } = await ownRun(sandbox, core);
    assert.equal(outcome, "failed", one.code);
    assert.deepEqual([error?.code, error?.details], [one.code, { company: "ANTHROPIC", ...one.details }]);
    assert.equal(events.filter((event) => event.kind === "error").length, 1);
    // The agent program saw a 403, which it does not repeat.
    assert.deepEqual([sandbox.calls.length, sandbox.statuses], [one.calls, [403]], one.code);
    assert.equal(core.settled[0]?.keyRefused, one.keyRefused === true);
    assert.equal(core.calls.includes("key"), false);
    assert.equal(JSON.stringify(events).includes("PLANTEDMARK"), false);
  }
});

test("deleting the key ends a run at once with CODE_KEY_DELETED, not as cancelled; a run on credits goes on", async () => {
  const waiting = hang();
  const events: Array<RunnerEvent> = [];
  const runner = new ContainerRunner({ sandbox: waiting, core: () => new FakeCore() });
  const going = runner.run(input({ ownKey: true }), async (event) => {
    events.push(event);
    if (event.payload.phase === "running") {setTimeout(() => {
      runner.endOwnRun("CODE_KEY_DELETED", { runId: "another-run" });
      runner.endOwnRun("CODE_KEY_DELETED");
    }, 5);}
  }, new AbortController().signal);
  assert.equal(await going, "failed");
  assert.deepEqual([events.at(-1)?.kind, events.at(-1)?.payload.code, events.at(-1)?.payload.details], ["error", "CODE_KEY_DELETED", { company: "ANTHROPIC" }]);
  assert.ok(waiting.killed > 0);

  const sandbox = new FakeSandbox([text("Done."), step(1, 1)]);
  const credits = new ContainerRunner({ sandbox, core: () => new FakeCore() });
  assert.equal(await credits.run(input({ savePublish: keep([]) }), async () => { credits.endOwnRun("CODE_KEY_DELETED"); }, new AbortController().signal), "completed");
});

test("the config folder keeps OpenCode from installing its plugin package during a run", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "push-config-"));
  try {
    const script = INSTALL_PLUGINS.replace('"/home/agent/.config/opencode"', JSON.stringify(dir));
    const install = (files: Array<{ path: string; body: string }>): void => {
      execFileSync(process.execPath, ["-e", script], { input: JSON.stringify(files) });
    };
    install([{ path: "skills/p1/a/SKILL.md", body: "one" }]);
    install([{ path: "skills/p2/b/SKILL.md", body: "two" }]);
    // OpenCode 1.19.6 (core/src/npm.ts) skips the install when node_modules exists and the lock file's root names the package.
    assert.equal(existsSync(path.join(dir, "node_modules")), true);
    const lock: unknown = JSON.parse(readFileSync(path.join(dir, "package-lock.json"), "utf8"));
    assert.deepEqual(lock, { packages: { "": { dependencies: { "@opencode-ai/plugin": "1.19.6" } } } });
    // The second run's files replace the first run's.
    assert.equal(readFileSync(path.join(dir, "skills/p2/b/SKILL.md"), "utf8"), "two");
    assert.equal(existsSync(path.join(dir, "skills/p1")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FREE_TEXT = "The run was cut off by a problem on our side. No credits were used.";

/** An agent run whose process ends with `exit`; `gone` when the container stops with it. */
const ending = (exit: number, gone: boolean, lines: Array<string> = []): FakeSandbox => {
  const sandbox = new FakeSandbox(async function* () {
    sandbox.gone = gone;
    yield* lines;
  });
  sandbox.agentExit = exit;
  return sandbox;
};

const lastError = (events: Array<RunnerEvent>) => events.filter((event) => event.kind === "error").at(-1)?.payload;

test("a container that goes away under the run is lost: core hears it and the person reads that no credits were used", async () => {
  const core = new FakeCore();
  const { outcome, events } = await run(ending(-1, true), core);
  assert.equal(outcome, "failed");
  assert.deepEqual(core.lostSettles, [{ changes: false }]);
  assert.deepEqual([lastError(events)?.code, lastError(events)?.message], ["RUN_LOST", FREE_TEXT]);

  const charged = new FakeCore();
  charged.lostFree = false;
  const third = await run(ending(-1, true), charged, { prompt: "플래그 이름을 바꿔 줘" });
  assert.equal(lastError(third.events)?.message, "작업이 저희 쪽 문제로 끊겼어요.");
});

test("a run the person's program or its time took down is not lost", async () => {
  for (const [name, sandbox] of [
    ["the agent failed in a live container", ending(1, false)],
    ["out of memory", ending(1, true, ["FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"])],
    ["disk full", ending(1, true, ["error: write failed: No space left on device"])],
  ] as const) {
    const core = new FakeCore();
    const { events } = await run(sandbox, core);
    assert.deepEqual(core.lostSettles, [undefined], name);
    assert.equal(lastError(events)?.code, "AGENT_FAILED", name);
  }

  const slow = new FakeCore();
  const sandbox = new FakeSandbox(async function* () {
    sandbox.gone = true;
    yield* [];
    await new Promise((resolve) => { setTimeout(resolve, 80); });
  });
  const timedOut = await run(sandbox, slow, {}, new AbortController().signal, { wallMs: 40, silentMs: 60_000 });
  assert.equal(lastError(timedOut.events)?.code, "RUN_TIMEOUT");
  assert.deepEqual(slow.lostSettles, [undefined]);
});

test("a killed process is no sign by itself: with the container gone it is lost, unless the output says why", async () => {
  const bare = new FakeCore();
  const lost = await run(ending(137, true), bare);
  assert.deepEqual(bare.lostSettles, [{ changes: false }]);
  assert.deepEqual([lastError(lost.events)?.code, lastError(lost.events)?.message], ["RUN_LOST", FREE_TEXT]);

  const said = new FakeCore();
  const own = await run(ending(137, true, ["fatal: Out of memory, malloc failed"]), said);
  assert.deepEqual(said.lostSettles, [undefined]);
  assert.equal(lastError(own.events)?.code, "AGENT_FAILED");
});

test("a stop at the moment the container goes away is a stop", async () => {
  const stop = new AbortController();
  const core = new FakeCore();
  const sandbox = new FakeSandbox(async function* () {
    sandbox.gone = true;
    stop.abort();
    yield* [];
  });
  const { outcome } = await run(sandbox, core, {}, stop.signal);
  assert.equal(outcome, "cancelled");
  assert.deepEqual(core.lostSettles, [undefined]);
});

test("a settle that fails twice works the third time, and after four tries it is left to core", async () => {
  const retry = { wallMs: 60_000, silentMs: 60_000, retryMs: 1 };
  const twice = new FakeCore();
  twice.failSettles = 2;
  await run(ending(-1, true), twice, {}, new AbortController().signal, retry);
  assert.deepEqual(twice.calls.filter((call) => call === "settle").length, 3);
  assert.equal(twice.settled.length, 1);

  const never = new FakeCore();
  never.failSettles = 9;
  const { events } = await run(ending(-1, true), never, {}, new AbortController().signal, retry);
  assert.equal(never.calls.filter((call) => call === "settle").length, 4);
  // Core did not say it is free, so nothing is said about credits.
  assert.equal(lastError(events)?.message, "The run was cut off by a problem on our side.");
});

test("saved changes are reported to core; a report that fails leaves the publish as it is, and the settle repeats it", async () => {
  const told = new FakeCore();
  const first = await run(new FakeSandbox([text("Done.")]), told);
  assert.deepEqual(told.reported.map((report) => report.ready), [true]);
  assert.equal(first.drafts.length, 1);

  const away = new FakeCore();
  away.failChanges = true;
  const second = await run(new FakeSandbox([text("Done.")]), away);
  assert.equal(second.outcome, "completed");
  assert.equal(second.events.some((event) => event.kind === "publish_pending"), true);

  // The container is gone after the changes were saved: they are there to approve, and no text speaks of cost.
  const kept = new FakeCore();
  kept.failChanges = true;
  const sandbox = new FakeSandbox([text("Done.")]);
  const events: Array<RunnerEvent> = [];
  const runner = new ContainerRunner({ sandbox, core: () => kept, limits: { wallMs: 60_000, silentMs: 60_000 } });
  await runner.run(input({ savePublish: keep([]) }), async (event) => {
    events.push(event);
    if (event.kind === "publish_pending") {
      sandbox.gone = true;
      throw new Error("the container is gone");
    }
  }, new AbortController().signal);
  assert.deepEqual(kept.lostSettles, [{ changes: true }]);
  assert.equal(lastError(events)?.message, "The run stopped because of a problem on our side. Its changes are ready for you to look at.");
});

const NUMBER = "900101-1234567";
const MASKED = "900101-1******";
const keepText = (value: string): string => value;
const NUMBERED = [
  "diff --git a/src/900101-1234567.ts b/src/900101-1234567.ts",
  "index 9001011..1234567 100644",
  "--- a/src/900101-1234567.ts",
  "+++ b/src/900101-1234567.ts",
  `@@ -1,5 +1,5 @@ const rrn = "${NUMBER}";`,
  " 여권번호",
  " 123456789",
  `-${NUMBER}`,
  `+id: ${NUMBER}`,
  ` ${NUMBER}`,
];
const EXPECTED = [
  "diff --git a/src/900101-1******.ts b/src/900101-1******.ts",
  "index 9001011..1234567 100644",
  "--- a/src/900101-1******.ts",
  "+++ b/src/900101-1******.ts",
  `@@ -1,5 +1,5 @@ const rrn = "${MASKED}";`,
  " 여권번호",
  " 1********",
  `-${MASKED}`,
  `+id: ${MASKED}`,
  ` ${MASKED}`,
];

test("a tool event leaves masked: the command, the title, the error and the error line, each masked before it is clipped", () => {
  const state = { status: "error", input: { command: `echo ${NUMBER}` }, title: `echo ${NUMBER}`, error: `${"x".repeat(490)} ${NUMBER}` };
  const [event] = parseAgentLine(line({ type: "tool_use", part: { tool: "bash", state } }), keepText).events;
  assert.deepEqual(event?.payload.input, { command: `echo ${MASKED}` });
  assert.equal(event?.payload.title, `echo ${MASKED}`);
  assert.equal(event?.payload.error, `${"x".repeat(490)} 900101-1*…`);
  const long = parseAgentLine(line({ type: "error", error: { data: { message: `${"x".repeat(489)} ${NUMBER}` } } }), keepText);
  assert.equal(long.error, `${"x".repeat(489)} 900101-1**…`);
});

test("a diff is masked on added, removed and unchanged lines, with the word on the line before, and keeps its shape", () => {
  assert.equal(maskDiff(NUMBERED.join("\n")), EXPECTED.join("\n"));
  const [event] = diffEvents(NUMBERED.join("\n"), keepText);
  assert.deepEqual(event?.payload, { path: "src/900101-1******.ts", patch: EXPECTED.join("\n") });
  const tally = new DiffTally();
  for (const item of NUMBERED) {tally.add(item);}
  assert.equal(tally.diff, `${EXPECTED.join("\n")}\n`);
  assert.deepEqual(tally.files, [{ path: "src/900101-1******.ts", status: "modified", added: 1, removed: 1 }]);
  const plain = `${PATCH.join("\n")}\n\\ No newline at end of file\n`;
  assert.equal(maskDiff(plain), plain);
});

test("error texts are masked before they are cut", () => {
  assert.equal(lastLines([`${"x".repeat(489)} ${NUMBER}`]), `${"x".repeat(489)} 900101-1**…`);
  assert.equal(runFailureOf(new RunError("X", `bad ${NUMBER}`), false, keepText).message, `bad ${MASKED}`);
  assert.equal(publishFailureOf(new RunError("X", `${"x".repeat(489)} ${NUMBER}`)).message, `${"x".repeat(489)} 900101-1**`);
});

test("a run stores the diff and the proposal masked, the proposal stays JSON, and the bundle keeps the number", async () => {
  const sandbox = new FakeSandbox([step(1, 1)]);
  sandbox.diff = NUMBERED;
  sandbox.bundle = `file ${NUMBER}`;
  sandbox.proposals = [line({ type: "issue", title: `number ${NUMBER}`, body: `a "quoted"\n${NUMBER}`, target: null })];
  const proposed: Array<ActionDraft> = [];
  const { drafts, events } = await run(sandbox, new FakeCore(), { proposeAction: async (draft) => { proposed.push(draft); return { refused: "X" }; } });
  assert.equal(drafts[0]?.diff, `${EXPECTED.join("\n")}\n`);
  assert.equal(new TextDecoder().decode(drafts[0]?.bundle), `file ${NUMBER}`);
  assert.deepEqual(proposed, [{ type: "issue", title: `number ${MASKED}`, body: `a "quoted"\n${MASKED}`, target: null }]);
  assert.equal(events.filter((event) => JSON.stringify(event).includes(NUMBER)).length, 0);
});

test("a number split around a tool call is masked in the tokens, the summary and done", async () => {
  const sandbox = new FakeSandbox([
    text(`주민번호 ${NUMBER.slice(0, 7)}`),
    tool("read", { filePath: "a.txt" }),
    text(NUMBER.slice(7)),
    step(1, 1),
  ]);
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "completed");
  const tokens = events.filter((event) => event.kind === "token").map((event) => String(event.payload.text));
  assert.equal(tokens.join(""), `주민번호 ${MASKED}`);
  const blob = JSON.stringify(events).replaceAll(/[\s\-+./_|*'"]/g, "");
  assert.equal(blob.includes(NUMBER.replaceAll("-", "")), false);
  assert.equal(String(events.find((event) => event.kind === "done")?.payload.summary).includes(NUMBER), false);
  assert.equal(events.some((event) => event.kind === "tool"), true);
});

test("a sentence with one digit leaves before the tool, in the order text, tool, text", async () => {
  const sandbox = new FakeSandbox([
    text("I will read 3 files."),
    tool("read", { filePath: "a.txt" }),
    text("Done."),
    step(1, 1),
  ]);
  const { events } = await run(sandbox, new FakeCore());
  const order = events.filter((event) => event.kind === "token" || event.kind === "tool").map((event) =>
    event.kind === "token" ? String(event.payload.text) : "tool");
  assert.deepEqual(order, ["I will read 3 files.", "tool", "Done."]);
});

test("a failed run still sends the held tail, and the number is masked", async () => {
  const sandbox = new FakeSandbox([
    text(`주민번호 ${NUMBER}`),
    line({ type: "error", error: { data: { message: "agent stopped" } } }),
  ]);
  sandbox.agentExit = 1;
  const { outcome, events } = await run(sandbox, new FakeCore());
  assert.equal(outcome, "failed");
  const tokens = events.filter((event) => event.kind === "token").map((event) => String(event.payload.text));
  assert.deepEqual(tokens, [`주민번호 ${MASKED}`]);
  assert.equal(JSON.stringify(events).includes(NUMBER), false);
});

test("a blocked host that carries a number is reported masked", async () => {
  const sandbox = new FakeSandbox(async function* () {
    await runner.networkBlocked(`a.${NUMBER}.example.com`);
    yield step(1, 1);
  });
  const events: Array<RunnerEvent> = [];
  const runner: ContainerRunner = new ContainerRunner({ sandbox, core: () => new FakeCore() });
  await runner.run(input({ savePublish: keep([]) }), async (event) => { events.push(event); }, new AbortController().signal);
  assert.equal(events.find((event) => event.payload.phase === "network_blocked")?.payload.host, `a.${MASKED}.example.com`);
});
