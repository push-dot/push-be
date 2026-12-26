/**
 * Internal routes code-api calls, as the session user, for the GitHub actions a Code run proposes and the
 * user approves (code-api src/actions.ts). core holds the token and makes the GitHub call itself: the user's
 * GitHub App user token when they authorized the app, else an installation token scoped to the session's
 * repository and to the fewest permissions the call needs. No answer carries a token.
 *
 * POST /api/v1/internal/code-actions/{sessionId}/pull-state  the session pull request: mergeable and checks
 * POST /api/v1/internal/code-actions/{sessionId}/merge       squash-merge the session pull request
 * POST /api/v1/internal/code-actions/{sessionId}/issue       open an issue
 * POST /api/v1/internal/code-actions/{sessionId}/comment     comment on a pull request or an issue
 *
 * The repository is always the session's. Only the session's own pull request can be merged.
 */

import { github } from "../outside.ts";
import { strictBody } from "../body.ts";
import { one } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { publishToken } from "./code-runs.ts";
import type { PublishToken } from "./code-runs.ts";
import { CODE_PUSH } from "./github-app.ts";
import type { TokenScope } from "./github-app.ts";

export const CODE_ACTIONS = "/api/v1/internal/code-actions";

type Permissions = NonNullable<TokenScope["permissions"]>;

/** Reading a pull request and the checks and statuses of its head commit. */
const PULL_READ: Permissions = { pull_requests: "read", checks: "read", statuses: "read", metadata: "read" };
/** Squash-merging: the merge writes the base branch (contents) through the pull request. */
const MERGE_WRITE: Permissions = CODE_PUSH;
const ISSUE_WRITE: Permissions = { issues: "write", metadata: "read" };
const PULL_COMMENT_WRITE: Permissions = { pull_requests: "write", metadata: "read" };

const CLOCK_SKEW_MS = 60_000;
const MAX_PAGES = 10;
const MAX_TITLE = 256;
const MAX_BODY = 60_000;

type Mergeable = "clean" | "blocked" | "dirty" | "unstable" | "behind" | "draft" | "unknown";

export interface Checks {
  state: "success" | "failure" | "pending" | "none";
  passed: number;
  failed: number;
  pending: number;
}

interface PullState {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  mergeable: Mergeable;
  headSha: string;
  checks: Checks;
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "content-type": "application/json",
  "user-agent": "push-core",
  "x-github-api-version": "2022-11-28",
});

/** GitHub's own message, without the token or anything shaped like one. */
const scrub = (text: string, token: string): string =>
  text.split(token).join("[redacted]").replaceAll(/\bgh[pousr]_[A-Za-z0-9_]{20,}/g, "[redacted]").slice(0, 500);

/** A refused call as an error code. Nothing was written: GitHub answered before acting. */
const failure = async (res: Response, token: string, what: string): Promise<HttpError> => {
  const answer: unknown = await res.json().catch(() => null);
  const message = scrub(isObject(answer) && typeof answer.message === "string" ? answer.message : "", token);
  if (res.status === 403 && /not accessible/i.test(message)) {
    return new HttpError(403, "GITHUB_PERMISSION_REQUIRED", `the GitHub App is missing a permission to ${what}`);
  }
  return new HttpError(502, "GITHUB_CALL_FAILED", message ? `GitHub ${res.status}: ${message}` : `GitHub ${res.status}: could not ${what}`);
};

interface SessionRow {
  repo: string;
  prNumber: number | null;
}

const sessionOf = async (ctx: Ctx, sessionId: string): Promise<SessionRow> => {
  const row = await one(ctx.deps.query,
    "SELECT repo_full_name, pr_url FROM code.code_sessions WHERE id = $1 AND owner_user_id = $2", [sessionId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const repo = row.repo_full_name ? String(row.repo_full_name) : "";
  if (!repo) {throw new HttpError(409, "REPO_REQUIRED", "this session has no repository");}
  const number = Number(/\/pull\/(\d+)/.exec(String(row.pr_url ?? ""))?.[1]);
  return { repo, prNumber: Number.isSafeInteger(number) && number > 0 ? number : null };
};

/** The acting token. An installation that lacks a permission is named as such, never widened. */
const tokenFor = async (ctx: Ctx, repo: string, permissions: Permissions): Promise<PublishToken> => {
  try {
    return await publishToken(ctx, repo, permissions);
  } catch (error) {
    if (error instanceof HttpError && error.code === "GITHUB_REPO_NOT_ALLOWED") {
      throw new HttpError(403, "GITHUB_PERMISSION_REQUIRED", "the GitHub App cannot reach this repository with the permissions this action needs", {
        permissions: { ...permissions },
      });
    }
    throw error;
  }
};

const numberOf = (value: unknown, field: string): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {throw fieldError(field, "must be a positive integer");}
  return number;
};

const textOf = (value: unknown, field: string, max: number, required: boolean): string | null => {
  if (value === null || value === undefined) {
    if (required) {throw fieldError(field, "is required");}
    return null;
  }
  const text = String(value);
  if ((required && !text.trim()) || text.length > max) {throw fieldError(field, `must be ${required ? "1" : "0"}-${max} characters`);}
  return text;
};

const MERGEABLE: ReadonlyArray<Mergeable> = ["clean", "blocked", "dirty", "unstable", "behind", "draft", "unknown"];

const PASSED = new Set(["success", "neutral", "skipped"]);

export const checksOf = (runs: Array<unknown>, statuses: Array<unknown>): Checks => {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const run of runs) {
    if (!isObject(run)) {continue;}
    if (run.status !== "completed") {pending += 1;}
    else if (PASSED.has(String(run.conclusion))) {passed += 1;}
    else {failed += 1;}
  }
  for (const status of statuses) {
    if (!isObject(status)) {continue;}
    if (status.state === "success") {passed += 1;}
    else if (status.state === "pending") {pending += 1;}
    else {failed += 1;}
  }
  const state = failed ? "failure" : pending ? "pending" : passed ? "success" : "none";
  return { state, passed, failed, pending };
};

const getJson = async (ctx: Ctx, url: string, token: string, what: string): Promise<JsonObject> => {
  const res = await github(ctx)(url, { headers: githubHeaders(token) });
  if (res.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!res.ok) {throw await failure(res, token, what);}
  const body: unknown = await res.json();
  return isObject(body) ? body : {};
};

const pullState = async (ctx: Ctx, repo: string, number: number, token: string): Promise<PullState> => {
  const api = `https://api.github.com/repos/${repo}`;
  const pull = await getJson(ctx, `${api}/pulls/${number}`, token, "read the pull request");
  const head = isObject(pull.head) ? String(pull.head.sha ?? "") : "";
  const raw = pull.mergeable_state;
  const mergeable: Mergeable = pull.draft === true ? "draft" : raw === "has_hooks" ? "clean" : MERGEABLE.find((item) => item === raw) ?? "unknown";
  let checks: Checks = { state: "none", passed: 0, failed: 0, pending: 0 };
  if (head) {
    const runs = await getJson(ctx, `${api}/commits/${head}/check-runs?per_page=100`, token, "read the checks");
    const combined = await getJson(ctx, `${api}/commits/${head}/status`, token, "read the commit statuses");
    checks = checksOf(Array.isArray(runs.check_runs) ? runs.check_runs : [], Array.isArray(combined.statuses) ? combined.statuses : []);
  }
  return {
    number,
    url: typeof pull.html_url === "string" ? pull.html_url : `https://github.com/${repo}/pull/${number}`,
    state: pull.merged === true ? "merged" : pull.state === "open" ? "open" : "closed",
    mergeable,
    headSha: head,
    checks,
  };
};

const readPull = async (ctx: Ctx, sessionId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, { number: { kind: "int", required: true } });
  const number = numberOf(body.values.number, "number");
  const session = await sessionOf(ctx, sessionId);
  if (session.prNumber !== number) {throw new HttpError(409, "PR_NOT_FROM_SESSION", "this session did not open that pull request");}
  const { token } = await tokenFor(ctx, session.repo, PULL_READ);
  const state = await pullState(ctx, session.repo, number, token);
  return data(200, { number: state.number, url: state.url, state: state.state, mergeable: state.mergeable, checks: { ...state.checks } }, ctx.rid);
};

/** Refuses what GitHub would refuse, or what branch protection lets only an admin through. */
const mergeBlocker = (state: PullState): HttpError | null => {
  if (state.state !== "open") {return new HttpError(409, "PR_NOT_MERGEABLE", `the pull request is ${state.state}`);}
  if (state.mergeable === "dirty" || state.mergeable === "behind" || state.mergeable === "draft" || state.mergeable === "unknown") {
    return new HttpError(409, "PR_NOT_MERGEABLE", `the pull request is ${state.mergeable}`);
  }
  if (state.mergeable === "blocked") {
    return state.checks.failed || state.checks.pending
      ? new HttpError(409, "CHECKS_FAILING", "a check failed or is still running")
      : new HttpError(409, "BRANCH_PROTECTED", "branch protection or a required review blocks the merge");
  }
  return null;
};

const merge = async (ctx: Ctx, sessionId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    number: { kind: "int", required: true },
    title: { kind: "str", nullable: true },
    body: { kind: "str", nullable: true },
  });
  const number = numberOf(body.values.number, "number");
  const title = textOf(body.values.title, "title", MAX_TITLE, false);
  const message = textOf(body.values.body, "body", MAX_BODY, false);
  const session = await sessionOf(ctx, sessionId);
  if (session.prNumber !== number) {throw new HttpError(409, "PR_NOT_FROM_SESSION", "this session did not open that pull request");}
  const read = await tokenFor(ctx, session.repo, PULL_READ);
  const state = await pullState(ctx, session.repo, number, read.token);
  const blocker = mergeBlocker(state);
  if (blocker) {throw blocker;}
  const write = read.as === "user" ? read : await tokenFor(ctx, session.repo, MERGE_WRITE);
  const request: JsonObject = { merge_method: "squash", sha: state.headSha };
  if (title?.trim()) {request.commit_title = title;}
  if (message !== null) {request.commit_message = message;}
  const res = await github(ctx)(`https://api.github.com/repos/${session.repo}/pulls/${number}/merge`, {
    method: "PUT", headers: githubHeaders(write.token), body: JSON.stringify(request),
  });
  if (res.ok) {
    const merged: unknown = await res.json().catch(() => null);
    const sha = isObject(merged) && typeof merged.sha === "string" ? merged.sha : null;
    return data(200, { url: state.url, number, sha, as: write.as }, ctx.rid);
  }
  // 405: protection or a required check refused it; 409: the head moved since it was read.
  if (res.status === 405) {
    const answer: unknown = await res.json().catch(() => null);
    const reason = isObject(answer) ? String(answer.message ?? "") : "";
    if (/check/i.test(reason)) {throw new HttpError(409, "CHECKS_FAILING", "a required check failed or is still running");}
    throw new HttpError(409, "BRANCH_PROTECTED", "branch protection or a required review blocks the merge");
  }
  if (res.status === 409) {throw new HttpError(409, "PR_NOT_MERGEABLE", "the pull request changed since it was checked");}
  throw await failure(res, write.token, "merge the pull request");
};

const sinceOf = (value: unknown): number | null => {
  if (value === null || value === undefined) {return null;}
  const at = Date.parse(String(value));
  if (Number.isNaN(at)) {throw fieldError("since", "must be a time");}
  return at - CLOCK_SKEW_MS;
};

/**
 * What this app already posted to the list at `url` at or after `floor` that `same` accepts, or null. An approve
 * repeated after a stop answers with it and posts nothing.
 */
const postedSince = async (
  ctx: Ctx, url: string, token: string, floor: number, same: (item: JsonObject) => boolean,
): Promise<JsonObject | null> => {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await github(ctx)(`${url}since=${new Date(floor).toISOString()}&per_page=100&page=${page}`, { headers: githubHeaders(token) });
    if (!res.ok) {throw await failure(res, token, "look for an earlier post");}
    const list: unknown = await res.json().catch(() => null);
    if (!Array.isArray(list)) {break;}
    const found = list.filter(isObject).find((item) => Date.parse(String(item.created_at)) >= floor
      && isObject(item.performed_via_github_app) && String(item.performed_via_github_app.id) === ctx.env.GITHUB_APP_ID && same(item));
    if (found) {return found;}
    if (list.length < 100) {return null;}
  }
  throw new HttpError(502, "GITHUB_CALL_FAILED", "could not look for an earlier post");
};

const openIssue = async (ctx: Ctx, sessionId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    title: { kind: "str", required: true },
    body: { kind: "str", nullable: true },
    since: { kind: "str", nullable: true },
  });
  const floor = sinceOf(body.values.since);
  const title = textOf(body.values.title, "title", MAX_TITLE, true) ?? "";
  const text = textOf(body.values.body, "body", MAX_BODY, false) ?? "";
  const session = await sessionOf(ctx, sessionId);
  const { token, as } = await tokenFor(ctx, session.repo, ISSUE_WRITE);
  const api = `https://api.github.com/repos/${session.repo}/issues`;
  let issue: unknown = floor === null ? null : await postedSince(ctx, `${api}?state=all&sort=created&direction=desc&`, token, floor,
    (item) => item.pull_request === undefined && item.title === title && String(item.body ?? "") === text);
  if (!issue) {
    const res = await github(ctx)(api, { method: "POST", headers: githubHeaders(token), body: JSON.stringify({ title, body: text }) });
    if (!res.ok) {throw await failure(res, token, "open the issue");}
    issue = await res.json().catch(() => null);
  }
  const url = isObject(issue) && typeof issue.html_url === "string" ? issue.html_url : "";
  const number = isObject(issue) ? Number(issue.number) : Number.NaN;
  if (!url || !Number.isSafeInteger(number)) {throw new HttpError(502, "GITHUB_CALL_FAILED", "GitHub did not return the issue");}
  return data(201, { url, number, as }, ctx.rid);
};

const comment = async (ctx: Ctx, sessionId: string): Promise<Response> => {
  const body = await strictBody(ctx.request, {
    kind: { kind: "str", required: true },
    number: { kind: "int", required: true },
    body: { kind: "str", required: true },
    since: { kind: "str", nullable: true },
  });
  const floor = sinceOf(body.values.since);
  const kind = String(body.values.kind);
  if (kind !== "pull_request" && kind !== "issue") {throw fieldError("kind", "must be pull_request or issue");}
  const number = numberOf(body.values.number, "number");
  const text = textOf(body.values.body, "body", MAX_BODY, true) ?? "";
  const session = await sessionOf(ctx, sessionId);
  const { token, as } = await tokenFor(ctx, session.repo, kind === "pull_request" ? PULL_COMMENT_WRITE : ISSUE_WRITE);
  const api = `https://api.github.com/repos/${session.repo}/issues/${number}/comments`;
  let posted: unknown = floor === null ? null : await postedSince(ctx, `${api}?`, token, floor, (item) => item.body === text);
  if (!posted) {
    const res = await github(ctx)(api, { method: "POST", headers: githubHeaders(token), body: JSON.stringify({ body: text }) });
    if (!res.ok) {throw await failure(res, token, "post the comment");}
    posted = await res.json().catch(() => null);
  }
  const url = isObject(posted) && typeof posted.html_url === "string" ? posted.html_url : "";
  const commentId = isObject(posted) ? Number(posted.id) : Number.NaN;
  if (!url || !Number.isSafeInteger(commentId)) {throw new HttpError(502, "GITHUB_CALL_FAILED", "GitHub did not return the comment");}
  return data(201, { url, number, commentId, as }, ctx.rid);
};

export const dispatchCodeActions = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  const match = /^\/api\/v1\/internal\/code-actions\/([^/]+)\/(pull-state|merge|issue|comment)$/.exec(path);
  if (!match) {return null;}
  const sessionId = requireUuid(decodeURIComponent(match[1]), "sessionId");
  if (match[2] === "pull-state") {return readPull(ctx, sessionId);}
  if (match[2] === "merge") {return merge(ctx, sessionId);}
  return match[2] === "issue" ? openIssue(ctx, sessionId) : comment(ctx, sessionId);
};
