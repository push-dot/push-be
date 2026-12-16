/**
 * core-api calls around one run, signed as the session user (services/core-api/src/routes/code-runs.ts).
 * Only over the private CORE binding: the public gateway refuses /api/v1/internal/*, and these
 * answers carry a model key and a repository token that must not cross it.
 */

import { HttpError, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { sendCore } from "./push-app.ts";
import type { Instance } from "./sandbox.ts";
import type { ToolEnv } from "./session.ts";

export interface RunGrant {
  /** OpenRouter key capped at the run's credit reservation. Revoked when the run settles. */
  openrouterKey: string;
  /** GitHub App installation token for the session's repository. Null when the session has none. */
  githubToken: string | null;
  /** How long each step of core's start took, in ms (core-api code-runs.ts timingMs). Null when core sent none. */
  timing?: JsonObject | null;
}

export interface RunUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Whose GitHub token pushes a publish: the user's (they authorized the app) or the app installation's. */
export type PublishedAs = "user" | "app";

export interface PushGrant {
  token: string;
  as: PublishedAs;
}

export interface PullRequestDraft {
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface CoreRuns {
  start(input: { runId: string; sessionId: string; model: string; repoFullName: string | null }): Promise<RunGrant>;
  /** `instance` is the container size the run used; core prices its time by it. */
  settle(runId: string, usage: RunUsage, instance: Instance): Promise<void>;
  openPullRequest(runId: string, draft: PullRequestDraft): Promise<string>;
  /** A fresh repository token for pushing an approved publish of this run, and whose it is. */
  pushToken(runId: string): Promise<PushGrant>;
}

const BASE = "/api/v1/internal/code-runs";

function stringOf(value: Json | undefined): string {
  return typeof value === "string" ? value : "";
}

/** The numbers of core's step timing, nothing else from it. */
function stepsOf(value: Json | undefined): JsonObject | null {
  if (!isJsonObject(value)) {return null;}
  return Object.fromEntries(Object.entries(value).filter(([, ms]) => typeof ms === "number" && Number.isFinite(ms)));
}

export function coreRuns(tools: ToolEnv, userId: string): CoreRuns {
  const secret = tools.secret.trim();
  const binding = tools.binding;
  const post = async (path: string, body: JsonObject): Promise<JsonObject> => {
    if (!secret || !binding) {throw new HttpError(503, "NOT_CONFIGURED", "code runs need the CORE binding");}
    const answer = await sendCore(
      { secret, binding, nowMs: tools.nowMs(), userId },
      { method: "POST", path, query: "", body: new TextEncoder().encode(JSON.stringify(body)), idempotencyKey: "" },
    );
    return isJsonObject(answer) ? answer : {};
  };
  return {
    async start(input) {
      const answer = await post(BASE, {
        runId: input.runId, sessionId: input.sessionId, model: input.model, repoFullName: input.repoFullName,
      });
      const openrouterKey = stringOf(answer.openrouterKey);
      if (!openrouterKey) {throw new HttpError(502, "RUN_START_FAILED", "core did not issue a run key");}
      const githubToken = stringOf(answer.githubToken) || null;
      if (input.repoFullName && !githubToken) {throw new HttpError(502, "RUN_START_FAILED", "core did not issue a repository token");}
      return { openrouterKey, githubToken, timing: stepsOf(answer.timingMs) };
    },
    async settle(runId, usage, instance) {
      await post(`${BASE}/${runId}/settle`, { usage: { ...usage }, instance });
    },
    async openPullRequest(runId, draft) {
      const answer = await post(`${BASE}/${runId}/pull-request`, { ...draft });
      const url = stringOf(answer.url);
      if (!url.startsWith("https://github.com/")) {throw new HttpError(502, "GITHUB_API_ERROR", "could not open the pull request");}
      return url;
    },
    async pushToken(runId) {
      const answer = await post(`${BASE}/${runId}/push-token`, {});
      const token = stringOf(answer.githubToken);
      if (!token) {throw new HttpError(502, "GITHUB_API_ERROR", "core did not issue a repository token");}
      return { token, as: answer.as === "user" ? "user" : "app" };
    },
  };
}
