import type { Route } from "./shared.ts";
import { get, post, ok, okList, obj, arr, str, int, nullable, ref, body, pathParam, query, enumOf, dateTime, uuid, any, sse } from "./shared.ts";

// The gateway checks the user and the plan (PRO or ULTRA), then proxies these to the code-api worker.
const codeModel = enumOf(
  "deepseek/deepseek-v4.1-flash-1017",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-sonnet-5-5",
  "openai/gpt-6-luna",
  "anthropic/claude-opus-5-5",
  "openai/gpt-6.1-terra",
);

const MODEL_RULE = "Optional model. Code is PRO and ULTRA only. PRO may pick deepseek/deepseek-v4.1-flash-1017, anthropic/claude-haiku-5-5, anthropic/claude-sonnet-5-5 or openai/gpt-6-luna; ULTRA adds anthropic/claude-opus-5-5 and openai/gpt-6.1-terra. A model above the plan is 403 MODEL_NOT_ALLOWED with details.requiredPlan; an unknown id is 400 VALIDATION_ERROR.";

const ATTACHMENTS_RULE = "attachments: optional list of up to 10 ids from POST /api/v1/code/attachments, each the caller's own and not used by another message, at most 25 MiB together; they need text. The run copies them into the workspace (.push-attachments/, not committed) and names them in the prompt; images and PDFs reach the model through its read tool. 400 VALIDATION_ERROR (field attachments) for a bad, unknown or used id, 413 PAYLOAD_TOO_LARGE over 25 MiB.";

const attachmentIds = { ...arr(uuid), maxItems: 10 };

const ACTION_STATUSES = ["PENDING", "DONE", "DISCARDED", "FAILED"];

export const routes: Array<Route> = [
  post("gateway", "/api/v1/code/attachments", {
    tag: "code",
    summary: "Upload a file for a Code message",
    description: "multipart/form-data with a `file` part, max 10 MiB. Accepted: png, jpeg, gif and webp images, PDF, and UTF-8 text (code, markdown, json and so on); the type comes from the bytes. 415 UNSUPPORTED_MEDIA_TYPE otherwise, 413 PAYLOAD_TOO_LARGE over 10 MiB or over the per-user quota (300 files, 500 MiB; uploads no message used are removed after 24 hours). Pass the returned id in attachments on a message or session create.",
    body: {
      required: true,
      content: { "multipart/form-data": { schema: obj({ file: { type: "string", format: "binary" } }) } },
    },
    responses: { 201: ok(ref("CodeAttachment"), "Created") },
  }),
  get("gateway", "/api/v1/code/sessions", {
    tag: "code",
    summary: "List Code sessions",
    params: [query("limit", int, "1-100, default 50")],
    responses: { 200: okList(ref("CodeSession")) },
  }),
  post("gateway", "/api/v1/code/sessions", {
    tag: "code",
    summary: "Create a Code session",
    description: `${MODEL_RULE} Without model the session takes the plan default: PRO anthropic/claude-sonnet-5-5, ULTRA anthropic/claude-opus-5-5. text, when set, starts the first run. Without the AI transfer agreement: 403 CONSENT_REQUIRED. ${ATTACHMENTS_RULE}`,
    body: body(obj({ title: str, repoFullName: nullable(str), text: str, model: codeModel, attachments: attachmentIds }, [])),
    responses: { 200: ok(ref("CodeSession"), "Idempotent replay"), 201: ok(ref("CodeSession"), "Created") },
  }),
  get("gateway", "/api/v1/code/sessions/{id}", {
    tag: "code",
    summary: "Read a Code session with its messages and events",
    params: [pathParam("id"), query("limit", int), query("after", int), query("before", int)],
    responses: { 200: ok(ref("CodeSessionDetail")) },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/messages/stream", {
    tag: "code",
    summary: "Send a message and stream the run",
    description: `${MODEL_RULE} A model here becomes the session's model for this and later runs; without one the session keeps its model. Without the AI transfer agreement: 403 CONSENT_REQUIRED, also in a session that began with it; a run that is going stops when the agreement is taken back. ${ATTACHMENTS_RULE}`,
    params: [pathParam("id")],
    body: body(obj({ text: str, model: codeModel, attachments: attachmentIds }, ["text"])),
    responses: { 200: sse({ event: any }, "Run events") },
  }),
  get("gateway", "/api/v1/code/sessions/{id}/files", {
    tag: "code",
    summary: "List files of the session repository",
    description: "Files and folders on the default branch of the session's repoFullName, for an @ file mention. Paths containing query (case ignored), at most 50. A session without a repository returns []. Errors from GitHub pass through (409 GITHUB_NOT_CONNECTED, 404).",
    params: [pathParam("id"), query("query", str, "Part of a path, at most 200 characters")],
    responses: { 200: ok(arr(ref("RepoFile"))) },
  }),
  get("gateway", "/api/v1/code/sessions/{id}/actions", {
    tag: "code",
    summary: "List the GitHub actions a run proposed",
    description: "Merges of the session's pull request, new issues and comments the agent proposed (stream event action_pending {actionId, actionType, repo, target, title}). Nothing reaches GitHub until one is approved. Newest first; none is [] (200). A PENDING merge shows mergeable and checks as they are now; the stored proposal keeps the state it was made with. A later run never changes an action; a proposal repeating a PENDING one (merge of the same pull request, comment on the same target with the same body, issue with the same title) is that action, with no new event. 400 VALIDATION_ERROR for an unknown status.",
    params: [pathParam("id"), query("status", enumOf(...ACTION_STATUSES), "Only actions with this status")],
    responses: { 200: okList(ref("CodeAction")) },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/actions/{actionId}/approve", {
    tag: "code",
    summary: "Approve a proposed GitHub action",
    description: "Needs an Idempotency-Key (400 without one). Runs the action once, as the user when they authorized the GitHub App (actedAs user) or else with an installation token scoped to the session's repository and to what the action needs (actedAs app). The same Idempotency-Key again returns the stored action. Conditions are checked again now. These leave the action PENDING, to approve again once the cause is fixed: 409 GITHUB_NOT_CONNECTED, 409 PR_NOT_FROM_SESSION, 409 PR_NOT_MERGEABLE (dirty, behind, draft, unknown, closed or merged; or the head moved), 409 CHECKS_FAILING (a check failed or is pending, or GitHub refused for a required check), 409 BRANCH_PROTECTED (protection or a required review), 403 GITHUB_PERMISSION_REQUIRED (the GitHub App lacks a permission the action needs; details.permissions names the scope asked for), 403 GITHUB_REPO_NOT_ALLOWED. Any other GitHub error is 502 GITHUB_CALL_FAILED with GitHub's message, scrubbed, and marks the action FAILED. 409 ACTION_NOT_PENDING when it is already DONE (with another key), DISCARDED or FAILED. 404 NOT_FOUND for an unknown action.",
    params: [pathParam("id"), pathParam("actionId")],
    responses: { 200: ok(ref("CodeAction")) },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/actions/{actionId}/discard", {
    tag: "code",
    summary: "Discard a proposed GitHub action",
    description: "Marks a PENDING action DISCARDED without reaching GitHub. 409 ACTION_NOT_PENDING when it was already decided. 404 NOT_FOUND for an unknown action.",
    params: [pathParam("id"), pathParam("actionId")],
    responses: { 200: ok(ref("CodeAction")) },
  }),
];

const sessionFields = {
    id: uuid,
    title: str,
    status: enumOf("idle", "running", "waiting_input", "completed", "failed"),
    repoFullName: nullable(str),
    prUrl: nullable(str),
    conversationId: nullable(uuid),
    approvalId: nullable(uuid),
    model: { ...nullable(codeModel), description: "Model the session runs on. null for sessions made before models were stored." },
    path: str,
    createdAt: dateTime,
    updatedAt: dateTime,
};

const attachment = obj({
  id: uuid,
  name: str,
  mediaType: str,
  kind: enumOf("image", "pdf", "text"),
  sizeBytes: int,
  createdAt: dateTime,
});

export const schemas = {
  CodeSession: obj(sessionFields),
  CodeAttachment: attachment,
  CodeMessage: obj({
    id: uuid,
    role: enumOf("user", "assistant", "system"),
    body: str,
    attachments: { ...arr(ref("CodeAttachment")), description: "Files attached to this message" },
    createdAt: dateTime,
  }),
  CodeSessionDetail: obj({ ...sessionFields, messages: arr(ref("CodeMessage")), events: arr(any) }),
  CodeAction: obj({
    id: uuid,
    type: enumOf("merge", "issue", "comment"),
    status: enumOf(...ACTION_STATUSES),
    repo: { ...str, description: "owner/name, the session's repository" },
    target: {
      ...obj({ kind: enumOf("pull_request", "issue", "repo"), number: nullable(int), url: nullable(str) }),
      description: "merge: the session's pull request. issue: {kind: repo, number: null, url: null}. comment: the pull request or issue commented on.",
    },
    title: { ...nullable(str), description: "merge: the squash commit title (null: GitHub's default). issue: the issue title. comment: null." },
    body: { ...nullable(str), description: "merge: the commit message. issue: the issue body. comment: the comment." },
    merge: nullable(obj({
      pr: obj({ number: int, url: str }),
      method: enumOf("squash"),
      mergeable: enumOf("clean", "blocked", "dirty", "unstable", "behind", "draft", "unknown"),
      checks: obj({ state: enumOf("success", "failure", "pending", "none"), passed: int, failed: int, pending: int }),
    })),
    result: {
      ...nullable(obj({ url: str, number: nullable(int), sha: nullable(str), commentId: nullable(int) })),
      description: "Set once DONE. merge: the pull request url and number and the merge commit sha. issue: the new issue url and number. comment: the comment url, the target number and commentId.",
    },
    actedAs: nullable(enumOf("user", "app")),
    error: nullable(obj({ code: str, message: str })),
    createdAt: dateTime,
    decidedAt: nullable(dateTime),
  }),
};
