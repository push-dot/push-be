/**
 * Pending GitHub actions. A run proposes them (the agent's `push-action` tool, agent.ts); nothing reaches
 * GitHub until the user approves one. Approve asks core to make the call (core-api routes/code-actions.ts),
 * which holds the token: code-api, the container and the model never see one. Discard closes the action.
 */

import { HttpError, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { sendCore } from "./core-call.ts";
import type { ToolEnv } from "./session-values.ts";

export type ActionType = "merge" | "issue" | "comment";
export type ActionStatus = "PENDING" | "DONE" | "DISCARDED" | "FAILED";
type ActedAs = "user" | "app";
export type Mergeable = "clean" | "blocked" | "dirty" | "unstable" | "behind" | "draft" | "unknown";

export interface ActionTarget {
  kind: "pull_request" | "issue" | "repo";
  number: number | null;
  url: string | null;
}

interface Checks {
  state: "success" | "failure" | "pending" | "none";
  passed: number;
  failed: number;
  pending: number;
}

export interface MergeDetails {
  pr: { number: number; url: string };
  method: "squash";
  mergeable: Mergeable;
  checks: Checks;
}

interface ActionResult {
  url: string;
  number: number | null;
  sha: string | null;
  commentId: number | null;
}

interface ActionError {
  code: string;
  message: string;
}

export interface Action {
  id: string;
  sessionId: string;
  type: ActionType;
  status: ActionStatus;
  repo: string;
  target: ActionTarget;
  title: string | null;
  body: string | null;
  merge: MergeDetails | null;
  result: ActionResult | null;
  actedAs: ActedAs | null;
  error: ActionError | null;
  /** Idempotency-Key of the approve that ran it. */
  idempotencyKey: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** When an issue or comment was first sent to GitHub. Not shown to the app. */
  triedAt?: string | null;
}

/** What the agent asked for, as the `push-action` tool wrote it. Checked by the session runtime. */
export interface ActionDraft {
  type: ActionType;
  title: string | null;
  body: string | null;
  /** comment: the pull request or issue to comment on. Absent: the session's pull request. */
  target: { kind: "pull_request" | "issue"; number: number } | null;
}

export const ACTION_STATUSES: ReadonlyArray<ActionStatus> = ["PENDING", "DONE", "DISCARDED", "FAILED"];
export const MAX_TITLE = 256;
export const MAX_BODY = 60_000;
/** Most proposals one run may leave. */
export const MAX_PROPOSALS = 20;

export function presentAction(action: Action): JsonObject {
  return {
    id: action.id,
    type: action.type,
    status: action.status,
    repo: action.repo,
    target: { ...action.target },
    title: action.title,
    body: action.body,
    merge: action.merge ? { pr: { ...action.merge.pr }, method: action.merge.method, mergeable: action.merge.mergeable, checks: { ...action.merge.checks } } : null,
    result: action.result ? { ...action.result } : null,
    actedAs: action.actedAs,
    error: action.error ? { code: action.error.code, message: action.error.message } : null,
    createdAt: action.createdAt,
    decidedAt: action.decidedAt,
  };
}

/** The pending action a new proposal repeats: same type and target, and the same body (comment) or title (issue). */
export function sameProposal(existing: Action, type: ActionType, target: ActionTarget, title: string | null, body: string | null): boolean {
  if (existing.status !== "PENDING" || existing.type !== type) {return false;}
  if (existing.target.kind !== target.kind || existing.target.number !== target.number) {return false;}
  if (type === "comment") {return existing.body === body;}
  if (type === "issue") {return existing.title === title;}
  return true;
}

export function targetUrl(repo: string, kind: "pull_request" | "issue", number: number): string {
  return `https://github.com/${repo}/${kind === "pull_request" ? "pull" : "issues"}/${number}`;
}

/** What core answers for one GitHub call. */
interface PullState {
  number: number;
  url: string;
  mergeable: Mergeable;
  checks: Checks;
}

interface Done {
  result: ActionResult;
  as: ActedAs;
}

export interface CoreActions {
  pullState(sessionId: string, number: number): Promise<PullState>;
  /** `since`: an earlier try may have posted this, at that time or later. */
  run(action: Action, since?: string | null): Promise<Done>;
}

const MERGEABLE: ReadonlyArray<Mergeable> = ["clean", "blocked", "dirty", "unstable", "behind", "draft", "unknown"];

export function mergeableOf(value: unknown): Mergeable {
  return MERGEABLE.find((item) => item === value) ?? "unknown";
}

function numberOrNull(value: Json | undefined): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function checksOf(value: Json | undefined): Checks {
  const checks = isJsonObject(value) ? value : {};
  const state = checks.state === "success" || checks.state === "failure" || checks.state === "pending" ? checks.state : "none";
  return { state, passed: numberOrNull(checks.passed) ?? 0, failed: numberOrNull(checks.failed) ?? 0, pending: numberOrNull(checks.pending) ?? 0 };
}

const BASE = "/api/v1/internal/code-actions";

export function coreActions(tools: ToolEnv, userId: string): CoreActions {
  const secret = tools.secret.trim();
  const binding = tools.binding;
  const post = async (path: string, body: JsonObject): Promise<JsonObject> => {
    if (!secret || !binding) {throw new HttpError(503, "NOT_CONFIGURED", "code actions need the CORE binding");}
    const answer = await sendCore(
      { secret, binding, nowMs: tools.nowMs(), userId },
      { method: "POST", path, query: "", body: new TextEncoder().encode(JSON.stringify(body)), idempotencyKey: "" },
    );
    return isJsonObject(answer) ? answer : {};
  };
  return {
    async pullState(sessionId, number) {
      const answer = await post(`${BASE}/${sessionId}/pull-state`, { number });
      return { number, url: typeof answer.url === "string" ? answer.url : "", mergeable: mergeableOf(answer.mergeable), checks: checksOf(answer.checks) };
    },
    async run(action, since) {
      const path = `${BASE}/${action.sessionId}/${action.type}`;
      const number = action.target.number ?? 0;
      const body: JsonObject = action.type === "merge" ? { number, title: action.title, body: action.body }
        : action.type === "issue" ? { title: action.title ?? "", body: action.body }
          : { kind: action.target.kind, number, body: action.body ?? "" };
      const answer = await post(path, since ? { ...body, since } : body);
      const url = typeof answer.url === "string" ? answer.url : "";
      if (!url.startsWith("https://github.com/")) {throw new HttpError(502, "GITHUB_CALL_FAILED", "GitHub did not confirm the action");}
      return {
        result: {
          url,
          number: numberOrNull(answer.number),
          sha: typeof answer.sha === "string" ? answer.sha : null,
          commentId: numberOrNull(answer.commentId),
        },
        as: answer.as === "user" ? "user" : "app",
      };
    },
  };
}
