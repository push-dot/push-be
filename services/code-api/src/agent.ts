/**
 * The Code runner. Each run:
 * 1. core reserves credits, and mints a GitHub installation token when the session has a repository
 *    (core-runs.ts). A refused reservation ends the run before any container work;
 * 2. in parallel: core issues an OpenRouter key capped at the reservation, and the session's container
 *    starts, clones the repository onto the session branch push/code-<id> and is set up. The agent
 *    launches only when both are done; either failing stops the other and the run settles;
 * 3. OpenCode (`opencode run --format json`) works on the prompt with the session's model, editing
 *    files and running commands inside the container; its JSON events stream out as token, tool and
 *    status events;
 * 4. the runner commits, but pushes nothing: the new commits go to R2 as a git bundle with their diff, and
 *    wait for the user to approve them (publish.ts). Approve pushes the branch and opens the pull request;
 * 5. core settles the tokens at the model's price and revokes the key, whatever the run's end.
 *
 * A run on the user's own API key (own-key.ts) gets no OpenRouter key in step 2: OpenCode calls the company with a random
 * token of the run, and the proxy outside the container puts the key in. There is no way from such a run to OpenRouter.
 *
 * The GitHub token only reaches the git commands that need it (as an env value of that one command).
 * The model key only reaches the key proxy, never the container. Both are scrubbed from every event before it is stored.
 *
 * With a repository the agent also gets `push-action`, a command that proposes a merge, issue or comment
 * by writing it to a file. After the agent ends, each proposal becomes a pending action (actions.ts) that
 * the user approves or discards. The agent holds no GitHub token and calls nothing itself.
 */

import { changesFiles, DEFAULT_CHECKPOINT_TIMING } from "./checkpoint.ts";
import type { Checkpointer, CheckpointTiming } from "./checkpoint.ts";
import { isEnglish, runLost } from "./run-lost.ts";
import { HttpError } from "./http.ts";
import type { JsonObject } from "./http.ts";
import type { CoreRuns, RunUsage } from "./core-runs.ts";
import { NO_FUNDS_MARK } from "./egress.ts";
import { keyCompanyOf } from "./models.ts";
import type { KeyCompany } from "./models.ts";
import { pluginSnapshot } from "./runner.ts";
import type { AgentRunner, PublishJob, PublishResult, RunInput, RunOutcome, RunnerEvent } from "./runner.ts";
import { CA_ENV, CA_SOURCE, SandboxError } from "./sandbox.ts";
import type { ReadyTiming, Sandbox, StartWhy } from "./sandbox.ts";
import { ACTION_BIN, ACTION_RULES, REPLY_RULES, placeActionTool, proposeActions } from "./agent-actions.ts";
import { PROXIED_KEY, TOKEN_ENV, OPENROUTER_MODEL, opencodeConfig, companyModel, ownKeyConfig, installPlugins } from "./agent-config.ts";
import { RunError, codeOf, failureOf } from "./agent-error.ts";
import { promptWithAttachments, placeAttachments } from "./agent-files.ts";
import { branchOf, blankReply, gitAuthEnv, PREPARE_REPO, PREPARE_SCRATCH, GIT_IDENTITY, placeBundle, stage, checkpointerOf, restore } from "./agent-git.ts";
import { WORKSPACE, PATH, redactor, clip, emptyUsage, parseAgentLine, addUsage, diffEvents, valueOf, lastLines, collect } from "./agent-output.ts";

/** A host name the status event may carry, and how many a run reports. */
const HOST_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const MAX_BLOCKED_HOSTS = 20;

export interface RunLimits {
  /** Whole run, clone to pull request. */
  wallMs: number;
  /** The agent printed nothing for this long: it is stuck. */
  silentMs: number;
  /** The pause before a failed settle is tried again, times the try's number. */
  retryMs?: number;
}

const DEFAULT_LIMITS: RunLimits = { wallMs: 30 * 60_000, silentMs: 10 * 60_000 };

/** A settle that fails is tried this many times more, so an ended run is not taken for a lost one. */
const SETTLE_RETRIES = 3;
/** The person's own program filled the memory or the disk: such a run is not lost through our fault. */
const OUT_OF_ROOM = /out of memory|cannot allocate memory|no space left|ENOSPC|ENOMEM|heap limit/i;

const MAX_TEXT = 4000;
/** The model as OpenCode names it, and what tells it where to call. */
interface Launch {
  model: string;
  env: Record<string, string>;
}

export interface ContainerRunnerDeps {
  sandbox: Sandbox;
  core: (userId: string) => CoreRuns;
  limits?: RunLimits;
  nowMs?: () => number;
  /** How often checkpoints are taken. Tests shorten it. */
  checkpoint?: CheckpointTiming;
}

/** Cold-start phases measured in a run, in ms. Null when the run did not reach the phase, or (start, ready) the container was warm. */
type PhaseMs = {
  /** core's credit reservation (and repository token). */
  grant: number | null;
  /** core's own steps inside grant (lookup, stale, reserve, github; github overlaps reserve). */
  grantSteps: JsonObject | null;
  /** core issuing the run's OpenRouter key, alongside warmCheck through setup. */
  key: number | null;
  /** The probe that tells a warm container from a new one, before start. */
  warmCheck: number | null;
  start: number | null;
  ready: number | null;
  clone: number | null;
  /** After the checkout: plugins, push-action, attachments and the plugins status event. The agent launches after this and key. */
  setup: number | null;
  firstOutput: number | null;
  /** The agent process, launch to exit. */
  agent: number | null;
  /** After the agent until the run's last event: diff, commit, bundle, publish draft and proposed actions. */
  commit: number | null;
};

export class ContainerRunner implements AgentRunner {
  private readonly sandbox: Sandbox;
  private readonly core: (userId: string) => CoreRuns;
  private readonly limits: RunLimits;
  /** The current run's program ran out of memory or disk. */
  private outOfRoom = false;
  private readonly nowMs: () => number;
  private readonly checkpointTiming: CheckpointTiming;
  /** OpenCode's own session in this container, so a follow-up message keeps the conversation. */
  private agentSession: string | null = null;
  /** The running run's event sink and the hosts it already reported as blocked. Null between runs. */
  private blocks: { emit: (event: RunnerEvent) => Promise<void>; hosts: Set<string> } | null = null;

  /** The running run on the user's own key. Null between runs and for a run on credits. */
  private own: { runId: string; company: KeyCompany; stop: AbortController } | null = null;

  /** What the key proxy saw of the running run's model calls. Never read from the container. */
  private calls: { runId: string; answered: boolean; refused: boolean } | null = null;

  constructor(deps: ContainerRunnerDeps) {
    this.sandbox = deps.sandbox;
    this.core = deps.core;
    this.limits = deps.limits ?? DEFAULT_LIMITS;
    this.nowMs = deps.nowMs ?? Date.now;
    this.checkpointTiming = deps.checkpoint ?? DEFAULT_CHECKPOINT_TIMING;
  }

  /** One status event per distinct blocked host per run (at most MAX_BLOCKED_HOSTS: the container picks the names). Dropped between runs. */
  async networkBlocked(host: string): Promise<void> {
    const blocks = this.blocks;
    if (!blocks || !HOST_NAME.test(host) || blocks.hosts.has(host) || blocks.hosts.size >= MAX_BLOCKED_HOSTS) {return;}
    blocks.hosts.add(host);
    await blocks.emit({ kind: "status", payload: { phase: "network_blocked", host, message: `${host}에 접속하지 못했어요. 허용된 주소가 아니에요.` } });
  }

  modelAnswer(runId: string, answered: boolean): void {
    const calls = this.calls;
    if (calls?.runId !== runId) {return;}
    if (answered) {calls.answered = true;} else {calls.refused = true;}
  }

  /** The key was deleted, refused, out of money or limits: the run ends with that code, never as cancelled, and never goes on with credits. */
  endOwnRun(code: string, why: { runId?: string; retryAfterSec?: number | null } = {}): void {
    const own = this.own;
    if (!own || own.stop.signal.aborted || (why.runId !== undefined && why.runId !== own.runId)) {return;}
    const details: JsonObject = { company: own.company };
    if (code === "CODE_KEY_RATE_LIMITED") {details.retryAfterSec = why.retryAfterSec ?? null;}
    own.stop.abort(new RunError(code, "the run on the user's own API key ended", details));
  }

  /** The CA settings every network tool needs when the container reaches the internet only through the gate. */
  private net(): Record<string, string> {
    return this.sandbox.allowlist ? { ...CA_ENV } : {};
  }

  async run(input: RunInput, emit: (event: RunnerEvent) => Promise<void>, signal: AbortSignal): Promise<RunOutcome> {
    const model = input.model ?? "";
    const routed = OPENROUTER_MODEL.get(model);
    if (!routed) {
      await emit({ kind: "error", payload: { code: "MODEL_REQUIRED", message: "choose a model for this session" } });
      return "failed";
    }
    const company = input.ownKey ? keyCompanyOf(model) : null;
    if (input.ownKey && !company) {
      await emit({ kind: "error", payload: { code: "MODEL_NOT_ALLOWED", message: "this model runs on credits only" } });
      return "failed";
    }
    const core = this.core(input.userId);
    const runId = crypto.randomUUID();
    const keyStop = new AbortController();
    this.own = company ? { runId, company, stop: keyStop } : null;
    const calls = { runId, answered: false, refused: false };
    this.calls = calls;
    const usage = emptyUsage();
    const wall = AbortSignal.timeout(this.limits.wallMs);
    const stop = AbortSignal.any([signal, wall, keyStop.signal]);
    let scrub = redactor([]);
    let started = false;
    let proxied = false;
    let waive = false;
    const began = this.nowMs();
    this.blocks = { emit, hosts: new Set() };
    this.outOfRoom = false;
    // Set once the run saved changes to approve; core hears it at once, and again with the settle.
    let hasChanges = false;
    let settled = false;
    /** Ends the run at core. True when core made a lost run free. */
    const settle = async (lost: boolean): Promise<boolean> => {
      settled = true;
      for (let attempt = 0; ; attempt++) {
        try {
          return await core.settle(runId, usage, this.sandbox.instance, waive, codeOf(keyStop.signal.reason) === "CODE_KEY_REFUSED",
            !company && calls.refused && !calls.answered, lost ? { changes: hasChanges } : undefined);
        } catch (error) {
          // A run whose settle never arrives counts as lost: core then makes it free or charges its key's spend.
          if (attempt >= SETTLE_RETRIES) {
            console.error(`code run ${runId} settle failed: ${error instanceof HttpError ? error.code : "error"}`);
            return false;
          }
          await new Promise((resolve) => { setTimeout(resolve, (this.limits.retryMs ?? 1000) * (attempt + 1)); });
        }
      }
    };
    const ms: PhaseMs = {
      grant: null, grantSteps: null, key: null, warmCheck: null, start: null, ready: null, clone: null, setup: null, firstOutput: null, agent: null, commit: null,
    };
    /** Logs the run's timing as one line (code_run_timing) and returns it for the run's last event. Holds no secret or prompt. */
    const timing = (): JsonObject => {
      const record: JsonObject = { instance: this.sandbox.instance, coldStart: ms.start !== null, ms: { ...ms, total: this.nowMs() - began } };
      console.info(JSON.stringify({ event: "code_run_timing", sessionId: input.sessionId, runId, ...record }));
      return record;
    };
    try {
      await emit({ kind: "status", payload: { phase: "preparing", model } });
      const grant = await core.start({ runId, sessionId: input.sessionId, model, repoFullName: input.repoFullName, ownKey: company !== null, instance: this.sandbox.instance });
      ms.grant = this.nowMs() - began;
      ms.grantSteps = grant.timing ?? null;
      started = true;
      scrub = redactor([grant.githubToken ?? ""]);
      const branch = branchOf(input.sessionId);
      const repo = input.repoFullName;
      const cwd = repo ? `${WORKSPACE}/repo` : `${WORKSPACE}/scratch`;
      // The key and the container are made ready together. A failed key stops the container work at once
      // (core has released the reservation); a failed container waits for the key so settle revokes it.
      const keyAt = this.nowMs();
      // A run on the user's own key never asks for a key of ours.
      const keying = company ? Promise.resolve(randomToken()) : core.key(runId).finally(() => { ms.key = this.nowMs() - keyAt; });
      const halt = new AbortController();
      keying.catch(() => halt.abort());
      const [keyed, prepared] = await Promise.allSettled([
        keying,
        this.prepare(input, { githubToken: grant.githubToken, branch, cwd }, AbortSignal.any([stop, halt.signal]), scrub, emit, ms),
      ]);
      if (keyed.status === "rejected") {throw keyed.reason;}
      const secret = keyed.value;
      scrub = redactor([secret, grant.githubToken ?? ""]);
      if (prepared.status === "rejected") {throw prepared.reason;}
      const { base, files } = prepared.value;
      const running: JsonObject = { phase: "running", model };
      if (repo) {running.branch = branch;}
      if (grant.purchasedCredits) {running.purchasedCredits = true;}
      await emit({ kind: "status", payload: running });
      const prompt = promptWithAttachments(input.prompt, files);
      const texts: Array<string> = [];
      const agentAt = this.nowMs();
      const emitAgent = (event: RunnerEvent): Promise<void> => {
        ms.firstOutput ??= this.nowMs() - agentAt;
        return emit(event);
      };
      const proxy = this.sandbox.keyProxy;
      if (!proxy) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", "the key proxy is off; refusing to put the real key in the container");}
      proxied = true;
      let launch: Launch;
      if (company) {
        launch = { model: companyModel(model), env: { [TOKEN_ENV]: secret, OPENCODE_CONFIG_CONTENT: ownKeyConfig(company, model) } };
        await proxy.setOwnRun({ runId, userId: input.userId, token: secret, company, model: launch.model });
      } else {
        launch = { model: routed, env: { OPENROUTER_API_KEY: PROXIED_KEY, OPENCODE_CONFIG_CONTENT: opencodeConfig(routed) } };
        await proxy.setKey(secret, runId);
      }
      const checkpointer = repo && input.checkpoint ? checkpointerOf(this.sandbox, this.checkpointTiming, this.nowMs, input.checkpoint, cwd, stop, () => scrub) : null;
      let agentError: string | null = null;
      let ended = false;
      try {
        agentError = await this.agent(prompt, launch, cwd, repo ? `${ACTION_BIN}:${PATH}` : PATH, stop, scrub, usage, texts, emitAgent, checkpointer);
        ended = agentError === null;
      } finally {
        // A run that ends badly (the agent failed, stalled, timed out, or was cancelled) gets one last checkpoint of what it changed.
        await checkpointer?.stop(ended ? undefined : AbortSignal.timeout(this.checkpointTiming.finalMs));
      }
      const agentDone = this.nowMs();
      ms.agent = agentDone - agentAt;
      if (agentError?.includes(NO_FUNDS_MARK)) {
        console.error("code run refused: the AI provider answered 402");
        // No word about credits: after an answer the run is charged.
        throw new RunError("AGENT_FAILED", isEnglish(input.prompt) ? "I can't answer right now. Please try again later." : "지금은 답을 만들 수 없어요. 잠시 뒤 다시 해 주세요.");
      }
      if (agentError) {throw new RunError("AGENT_FAILED", agentError);}
      const diff = await collect(this.sandbox,["bash", "-c", "git add -A && git -c core.quotepath=off diff --cached --no-color --no-ext-diff"], { cwd, env: { PATH }, signal: stop }, scrub);
      const changes = diff.exitCode === 0 ? diffEvents(diff.lines.join("\n"), scrub) : [];
      for (const event of changes) {await emit(event);}
      let summary = clip(texts.join("\n\n").trim(), MAX_TEXT);
      const saved = async (): Promise<void> => {
        hasChanges = true;
        await core.changes(runId, true).catch(() => { console.error(`code run ${runId} could not report its changes`); });
      };
      const publishId = repo ? await stage(this.sandbox, input,{ runId, repo, branch, base, cwd, model, summary, stop, scrub, emit, saved }) : null;
      if (repo) {await input.checkpoint?.clear().catch(() => { console.error(`code run ${runId} checkpoint clear failed`); });}
      const proposed = repo ? await proposeActions(this.sandbox, input,stop, scrub, emit) : 0;
      if (!summary) {
        const changedFiles = changes.filter((event) => event.kind === "diff").length;
        if (changedFiles === 0 && !publishId && proposed === 0) {
          console.error(`code run ${runId} ended without a reply (${texts.length} agent text blocks)`);
          waive = true;
          throw new RunError("EMPTY_REPLY", "the agent ended without a reply");
        }
        summary = blankReply(input.prompt, changedFiles, proposed);
        await emit({ kind: "token", payload: { text: summary } });
        console.info(`code run ${runId} blank reply replaced (${texts.length} agent text blocks)`);
      }
      const done: JsonObject = { summary, model, usage: { ...usage }, filesChanged: changes.filter((event) => event.kind === "diff").length };
      if (input.prUrl) {done.prUrl = input.prUrl;}
      if (publishId) {done.publishId = publishId;}
      if (grant.purchasedCredits) {done.purchasedCredits = true;}
      ms.commit = this.nowMs() - agentDone;
      done.timing = timing();
      await emit({ kind: "done", payload: done });
      return "completed";
    } catch (error) {
      if (signal.aborted) {
        if (started) {timing();}
        return "cancelled";
      }
      const failure = failureOf(keyStop.signal.aborted ? keyStop.signal.reason : error, wall.aborted && !keyStop.signal.aborted, scrub);
      console.error(`code run ${runId} failed: ${failure.code}`);
      // The container is gone, and neither the person's program nor a limit of the run took it down: our fault.
      const lost = started && !wall.aborted && !keyStop.signal.aborted && !(error instanceof HttpError) && !this.outOfRoom
        && !OUT_OF_ROOM.test(String(failure.message)) && await this.sandbox.alive?.() === false;
      let payload = failure;
      if (lost) {
        const free = await settle(true);
        payload = runLost(input.prompt, hasChanges ? "CHANGES" : free ? "FREE" : "CHARGED");
      }
      if (started) {payload.timing = timing();}
      await emit({ kind: "error", payload });
      return "failed";
    } finally {
      this.blocks = null;
      this.own = null;
      // A finished run's key must not stay usable through the container's intercept.
      if (proxied) {
        const { keyProxy } = this.sandbox;
        await (company ? keyProxy?.setOwnRun(null) : keyProxy?.setKey(""))?.catch((error: unknown) => {
          console.error(`code run ${runId} key proxy reset failed: ${error instanceof SandboxError ? error.code : "error"}`);
        });
      }
      if (started && !settled) {await settle(false);}
    }
  }

  /**
   * Starts (or reuses) the container, checks out the session branch, and places plugins, push-action and
   * attachments: everything before the agent that needs no model key. Records warmCheck through setup.
   */
  private async prepare(
    input: RunInput, run: { githubToken: string | null; branch: string; cwd: string },
    stop: AbortSignal, scrub: (text: string) => string, emit: (event: RunnerEvent) => Promise<void>, ms: PhaseMs,
  ): Promise<{ base: string; files: Array<{ name: string; mediaType: string; kind: string; path: string }> }> {
    const { boot, checkMs } = await this.ready(stop, { sessionId: input.sessionId, reason: "run" });
    ms.warmCheck = checkMs;
    if (boot) {
      this.agentSession = null;
      ms.start = boot.startMs;
      ms.ready = boot.readyMs;
    }
    const repo = input.repoFullName;
    const cloning = this.nowMs();
    if (repo) {await placeBundle(this.sandbox, input.pending ?? null,stop, scrub);}
    const prepared = await collect(this.sandbox, ["bash", "-c", repo ? PREPARE_REPO : PREPARE_SCRATCH], {
      cwd: WORKSPACE,
      env: run.githubToken
        ? { PATH, PUSH_REPO: repo ?? "", PUSH_BRANCH: run.branch, ...this.net(), ...gitAuthEnv(run.githubToken) }
        : { PATH, PUSH_REPO: "", PUSH_BRANCH: run.branch, ...this.net() },
      signal: stop,
    }, scrub);
    const cloned = this.nowMs();
    ms.clone = cloned - cloning;
    if (prepared.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(prepared.lines));}
    await installPlugins(this.sandbox,input.plugins, stop, scrub);
    await placeActionTool(this.sandbox,stop, scrub, repo ? `${REPLY_RULES}\n${ACTION_RULES}` : REPLY_RULES);
    if (repo && input.checkpoint) {await restore(this.sandbox,input.checkpoint, valueOf(prepared.lines, "head"), run.cwd, stop, scrub, emit);}
    if (input.plugins.length) {await emit({ kind: "status", payload: { phase: "plugins", plugins: pluginSnapshot(input.plugins) } });}
    const files = await placeAttachments(this.sandbox,input.attachments ?? [], run.cwd, stop, scrub);
    ms.setup = this.nowMs() - cloned;
    return { base: valueOf(prepared.lines, "base"), files };
  }

  /**
   * `boot` is the start timing when the container was (re)started, so its workspace and agent session are new,
   * and null when it was warm. `checkMs` is how long telling the two apart took.
   */
  private async ready(signal: AbortSignal, why: StartWhy): Promise<{ boot: ReadyTiming | null; checkMs: number }> {
    const checking = this.nowMs();
    const probe = await this.sandbox.exec(["test", "-d", `${WORKSPACE}/.push`], { env: { PATH }, signal }).catch(() => null);
    const known = probe ? await probe.exitCode.catch(() => 1) === 0 : false;
    const checkMs = this.nowMs() - checking;
    if (known) {return { boot: null, checkMs };}
    const boot = await this.sandbox.ready(signal, why);
    const mark = await this.sandbox.exec(["mkdir", "-p", `${WORKSPACE}/.push`], { env: { PATH }, signal });
    await mark.exitCode;
    return { boot, checkMs };
  }

  private async agent(
    prompt: string, launch: Launch, cwd: string, path: string, stop: AbortSignal, scrub: (text: string) => string,
    usage: RunUsage, texts: Array<string>, emit: (event: RunnerEvent) => Promise<void>, checkpointer: Checkpointer | null,
  ): Promise<string | null> {
    const silent = new AbortController();
    const signal = AbortSignal.any([stop, silent.signal]);
    const argv = ["opencode", "run", "--format", "json", "--model", `push/${launch.model}`, "--dangerously-skip-permissions"];
    if (this.agentSession) {argv.push("--session", this.agentSession);}
    argv.push("--", prompt);
    const base = {
        PATH: path,
        HOME: "/home/agent",
        CI: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...launch.env,
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        // The repository's own opencode.json must not reroute the model or the key.
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        ...GIT_IDENTITY,
    };
    // Bun (opencode) honours NODE_EXTRA_CA_CERTS: the proxy's TLS is signed by Cloudflare's CA.
    const env = this.sandbox.allowlist
      ? { ...base, ...CA_ENV }
      : { ...base, NODE_EXTRA_CA_CERTS: CA_SOURCE, SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt" };
    const proc = await this.sandbox.exec(argv, { cwd, env, signal });
    let timer = setTimeout(() => silent.abort(), this.limits.silentMs);
    const onStop = (): void => proc.kill();
    signal.addEventListener("abort", onStop, { once: true });
    let error: string | null = null;
    try {
      for await (const line of proc.lines) {
        clearTimeout(timer);
        timer = setTimeout(() => silent.abort(), this.limits.silentMs);
        const parsed = parseAgentLine(line, scrub);
        if (parsed.agentSession) {this.agentSession = parsed.agentSession;}
        if (parsed.usage) {addUsage(usage, parsed.usage);}
        if (parsed.error) {error = parsed.error;}
        // What the tools themselves print, not what the agent says about the code.
        if (OUT_OF_ROOM.test(parsed.error ?? "") || (!line.startsWith("{") && OUT_OF_ROOM.test(line))) {this.outOfRoom = true;}
        if (parsed.text) {texts.push(parsed.text);}
        for (const event of parsed.events) {
          await emit(event);
          if (event.kind === "tool" && changesFiles(event.payload.name)) {checkpointer?.note();}
        }
        if (signal.aborted) {break;}
      }
      const code = await proc.exitCode.catch(() => -1);
      if (silent.signal.aborted && !stop.aborted) {throw new RunError("AGENT_STALLED", "the agent stopped responding");}
      if (stop.aborted) {throw stop.reason ?? new DOMException("The operation was aborted", "AbortError");}
      if (code !== 0) {return error ?? `the agent exited with ${code}`;}
      return error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onStop);
      proc.kill();
    }
  }

  /** Pushes an approved publish: the branch is rebuilt from its bundle, so a container that slept since the run is fine. */
  async publish(job: PublishJob, signal: AbortSignal): Promise<PublishResult> {
    const { publish } = job;
    if (!publish.branch.startsWith("push/code-") || publish.branch === publish.baseBranch) {
      throw new RunError("PROTECTED_BRANCH", "only the session branch can be pushed");
    }
    const core = this.core(job.userId);
    const { token, as } = await core.pushToken(publish.runId);
    const scrub = redactor([token]);
    if ((await this.ready(signal, { sessionId: job.sessionId, reason: "publish" })).boot) {this.agentSession = null;}
    await placeBundle(this.sandbox, job.bundle,signal, scrub);
    const cwd = `${WORKSPACE}/repo`;
    const prepared = await collect(this.sandbox, ["bash", "-c", PREPARE_REPO], {
      cwd: WORKSPACE, env: { PATH, PUSH_REPO: publish.repo, PUSH_BRANCH: publish.branch, ...this.net(), ...gitAuthEnv(token) }, signal,
    }, scrub);
    if (prepared.exitCode !== 0) {throw new RunError("REPO_CHECKOUT_FAILED", lastLines(prepared.lines));}
    if (valueOf(prepared.lines, "head") !== publish.commitSha) {throw new RunError("PUBLISH_STALE", "the approved commits could not be restored");}
    const pushed = await collect(this.sandbox,["git", "push", "--quiet", "origin", `${publish.commitSha}:refs/heads/${publish.branch}`], {
      cwd, env: { PATH, ...this.net(), ...gitAuthEnv(token) }, signal,
    }, scrub);
    if (pushed.exitCode !== 0) {throw new RunError("PUSH_FAILED", lastLines(pushed.lines));}
    if (job.prUrl) {return { prUrl: job.prUrl, publishedAs: as };}
    if (!publish.baseBranch) {return { prUrl: null, publishedAs: as };}
    const body = [
      scrub(clip(publish.summary || publish.title, 4000)),
      "",
      `Push Code session: ${job.sessionId}`,
    ].join("\n");
    const prUrl = await core.openPullRequest(publish.runId, { head: publish.branch, base: publish.baseBranch, title: publish.title, body });
    return { prUrl, publishedAs: as };
  }

}

/** The token the container gets in place of the user's key. It works only from this container and until the run ends. */
const randomToken = (): string => `push-run-${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");
