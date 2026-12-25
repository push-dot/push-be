import type { CoreRuns, RunGrant, RunUsage } from "./core-runs.ts";
import { HttpError } from "./http.ts";
import type { JsonObject } from "./http.ts";
import type { RunInput, RunOutcome, RunnerEvent } from "./runner.ts";
import type { Sandbox } from "./sandbox.ts";
import { proposeActions } from "./agent-actions.ts";
import { RunError } from "./agent-error.ts";
import { blankReply, stage } from "./agent-git.ts";
import { PATH, clip, collect, diffEvents } from "./agent-output.ts";

/** A settle that fails is tried this many times more, so an ended run is not taken for a lost one. */
const SETTLE_RETRIES = 3;

/** What a run has done so far, which decides how it is settled. */
export interface RunState {
  scrub: (text: string) => string;
  started: boolean;
  proxied: boolean;
  waive: boolean;
  /** Set once the run saved changes to approve; core hears it at once, and again with the settle. */
  hasChanges: boolean;
  settled: boolean;
}

export async function settleWithRetry(send: () => Promise<boolean>, runId: string, retryMs: number | undefined): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      // A run whose settle never arrives counts as lost: core then makes it free or charges its key's spend.
      if (attempt >= SETTLE_RETRIES) {
        console.error(`code run ${runId} settle failed: ${error instanceof HttpError ? error.code : "error"}`);
        return false;
      }
      await new Promise((resolve) => { setTimeout(resolve, (retryMs ?? 1000) * (attempt + 1)); });
    }
  }
}

/** After the agent: the diff, the publish draft, the proposed actions and the run's last event. */
export async function finishRun(sandbox: Sandbox, input: RunInput, run: {
  core: CoreRuns; runId: string; repo: string | null; branch: string; base: string; cwd: string; model: string; stop: AbortSignal;
  emit: (event: RunnerEvent) => Promise<void>; texts: Array<string>; usage: RunUsage; grant: RunGrant; ms: PhaseMs;
  agentDone: number; timing: () => JsonObject; nowMs: () => number; state: RunState;
}): Promise<RunOutcome> {
  const { core, runId, repo, branch, base, cwd, model, stop, emit, texts, usage, grant, ms, agentDone, timing, nowMs, state } = run;
  const scrub = state.scrub;
  const diff = await collect(sandbox, ["bash", "-c", "git add -A && git -c core.quotepath=off diff --cached --no-color --no-ext-diff"], { cwd, env: { PATH }, signal: stop }, scrub);
  const changes = diff.exitCode === 0 ? diffEvents(diff.lines.join("\n"), scrub) : [];
  for (const event of changes) {await emit(event);}
  let summary = clip(texts.join("\n\n").trim(), MAX_TEXT);
  const saved = async (): Promise<void> => {
    state.hasChanges = true;
    await core.changes(runId, true).catch(() => { console.error(`code run ${runId} could not report its changes`); });
  };
  const publishId = repo ? await stage(sandbox, input, { runId, repo, branch, base, cwd, model, summary, stop, scrub, emit, saved }) : null;
  if (repo) {await input.checkpoint?.clear().catch(() => { console.error(`code run ${runId} checkpoint clear failed`); });}
  const proposed = repo ? await proposeActions(sandbox, input, stop, scrub, emit) : 0;
  if (!summary) {
    const changedFiles = changes.filter((event) => event.kind === "diff").length;
    if (changedFiles === 0 && !publishId && proposed === 0) {
      console.error(`code run ${runId} ended without a reply (${texts.length} agent text blocks)`);
      state.waive = true;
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
  ms.commit = nowMs() - agentDone;
  done.timing = timing();
  await emit({ kind: "done", payload: done });
  return "completed";
}

const MAX_TEXT = 4000;

/** Cold-start phases measured in a run, in ms. Null when the run did not reach the phase, or (start, ready) the container was warm. */
export type PhaseMs = {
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
