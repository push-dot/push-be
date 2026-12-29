import type { Route } from "./shared.ts";
import { get, post, put, del, noContent, ok, okList, obj, closed, arr, str, int, bool, nullable, ref, body, pathParam, query, enumOf, dateTime, uuid, any, sse } from "./shared.ts";

// The gateway checks the user and the plan (PRO or ULTRA), then proxies these to the code-api worker.
const maskedKinds = { type: "array", items: enumOf("RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE", "SSN"), description: "What was hidden in the content; empty when nothing was." };
const codeModel = enumOf(
  "deepseek/deepseek-v4.1-flash-1017",
  "anthropic/claude-haiku-5-5",
  "anthropic/claude-sonnet-5-5",
  "openai/gpt-6-luna",
  "anthropic/claude-opus-5-5",
  "openai/gpt-6.1-terra",
);

const MODEL_RULE = "Optional model. Code is PRO and ULTRA only. PRO may pick deepseek/deepseek-v4.1-flash-1017, anthropic/claude-haiku-5-5, anthropic/claude-sonnet-5-5 or openai/gpt-6-luna; ULTRA adds anthropic/claude-opus-5-5 and openai/gpt-6.1-terra. A model above the plan is 403 MODEL_NOT_ALLOWED with details.requiredPlan; an unknown id is 400 VALIDATION_ERROR. An openai/ model, chosen now or stored on the session, needs the current AI transfer notice: 403 AI_TRANSFER_UPDATE_REQUIRED with details.version, or 403 CONSENT_REQUIRED without any agreement.";

const KEY_COMPANIES = ["ANTHROPIC", "OPENAI"];
const keySource = enumOf("CREDITS", "OWN_KEY");

const KEY_RULE = "keySource: what pays for the model, CREDITS or OWN_KEY (the caller's own API key). With OWN_KEY the model must be one of the companies in GET /api/v1/me/code-keys: 403 MODEL_NOT_ALLOWED (details.reason OWN_KEY), 409 CODE_KEY_REQUIRED or CODE_KEY_REFUSED (details.company). A run on an own key takes only the server time from the credits and never goes on with credits by itself; its stream can end with error CODE_KEY_REFUSED, CODE_KEY_NOT_ALLOWED (the company blocked the request; the key stays usable), CODE_KEY_NO_FUNDS, CODE_KEY_RATE_LIMITED (details.retryAfterSec, null when unknown), CODE_KEY_DELETED or CODE_KEY_CALL_LIMIT, each with details.company, or with what GET /api/v1/me/code-keys gives as reason.";

const ATTACHMENTS_RULE = "attachments: optional list of up to 10 ids from POST /api/v1/code/attachments, each the caller's own and not used by another message, at most 25 MiB together; they need text. The run copies them into the workspace (.push-attachments/, not committed) and names them in the prompt; images and PDFs reach the model through its read tool. 400 VALIDATION_ERROR (field attachments) for a bad, unknown or used id, 413 PAYLOAD_TOO_LARGE over 25 MiB.";

const attachmentIds = { ...arr(uuid), maxItems: 10 };

const ACTION_STATUSES = ["PENDING", "DONE", "DISCARDED", "FAILED"];

const RUN_OUTCOME = { outcome: nullable(ref("RunOutcome")), endedAt: nullable(dateTime) };

export const routes: Array<Route> = [
  get("core", "/api/v1/me/code-limits", {
    tag: "code",
    summary: "Read how much of the plan's Code limits is used",
    description: "One entry per limit of the plan: PRO has FIVE_HOURS and WEEK, ULTRA only WEEK, FREE none. A window starts with a run; endsAt is null while none is open. blocked is what a run that starts now would be refused with, or null. A run that is going is never stopped by a limit.",
    responses: { 200: ok(ref("CodeLimits")) },
  }),
  get("core", "/api/v1/me/code-keys", {
    tag: "code",
    summary: "Read the caller's own API keys for Code",
    description: "One key per company. Shows the company, the last 4 characters, the date and the status, never the key. available false names the reason; saved keys still show and can be deleted. models and defaultModel are what the caller's plan may run on a key of that company.",
    responses: { 200: ok(ref("CodeKeys")) },
  }),
  put("core", "/api/v1/me/code-keys/{company}", {
    tag: "code",
    summary: "Save an own API key for Code",
    description: "PRO and ULTRA. Needs the agreement for the company first (PUT /api/v1/me/consents/connections/anthropic or openai). The key is checked with the company's model list, which costs nothing, then stored encrypted; it replaces the one before. Any refusal changes nothing: 400 VALIDATION_ERROR (details.field key), 422 CODE_KEY_INVALID, 403 CODE_KEY_NOT_ALLOWED (the company blocked the request), 502 CODE_KEY_CHECK_FAILED, 403 CONNECTION_CONSENT_REQUIRED (details.service, details.version), 403 CONSENT_REQUIRED, 403 PLAN_REQUIRED, 403 FEATURE_DISABLED, 403 TERMS_UPDATE_REQUIRED (details.version), 429 RATE_LIMITED after 5 checks in an hour.",
    params: [pathParam("company", { ...enumOf(...KEY_COMPANIES), example: "ANTHROPIC" })],
    body: body(closed({ key: str })),
    responses: { 200: ok(ref("CodeKey")) },
  }),
  del("core", "/api/v1/me/code-keys/{company}", {
    tag: "code",
    summary: "Delete an own API key",
    description: "Works on every plan. Deletes the key at once, withdraws the agreement for the company, and stops the runs that use the key: their stream ends with error CODE_KEY_DELETED.",
    params: [pathParam("company", { ...enumOf(...KEY_COMPANIES), example: "ANTHROPIC" })],
    responses: { 204: noContent },
  }),
  post("gateway", "/api/v1/code/attachments", {
    tag: "code",
    summary: "Upload a file for a Code message",
    description: "multipart/form-data with a `file` part, max 10 MiB. Accepted: png, jpeg, gif and webp images, PDF, and UTF-8 text (code, markdown, json and so on); the type comes from the bytes. A PDF with a page that is a picture of text is 422 UNREADABLE_SOURCE with details.reason SCANNED_PAGE; so is one without readable text, without a reason; so is one that cannot be read to the end, with details.reason LOCKED_OR_DAMAGED or TOO_LONG and a message for the person; 503 TEMPORARILY_UNAVAILABLE when the PDF could not be checked. A registration number in a text file is masked, and a PDF with one is stored as its masked text: the answer then has kind text, mediaType text/plain and a name ending in .txt. So is a PDF with a number in an attached file, or with an attached file that cannot be read (originalRemovedReason HOLDS_FILES). 415 UNSUPPORTED_MEDIA_TYPE otherwise, 413 PAYLOAD_TOO_LARGE over 10 MiB or over the per-user quota (300 files, 500 MiB; uploads no message used are removed after 24 hours). Where pictures are read (the test server): a picture with a number is painted over and stored as PNG (name ending in .png, originalRemovedReason and maskedKinds set); 422 PICTURE_HOLDS_NUMBER (details.maskedKinds) when a number stays; 422 PICTURE_NOT_READABLE when its text could not be checked, which every GIF is; 503 TEMPORARILY_UNAVAILABLE without an answer. There a scanned PDF of at most 5 such pages is read, and pictures beside text in a PDF are read too. Pass the returned id in attachments on a message or session create.",
    body: {
      required: true,
      content: { "multipart/form-data": { schema: obj({ file: { type: "string", format: "binary" } }) } },
    },
    responses: { 201: ok(ref("CodeAttachmentUpload"), "Created") },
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
    description: `${MODEL_RULE} Without model the session takes the plan default: PRO anthropic/claude-sonnet-5-5, ULTRA anthropic/claude-opus-5-5. text, when set, starts the first run. ${KEY_RULE} Without keySource the session starts with CREDITS. Without the AI transfer agreement: 403 CONSENT_REQUIRED. 403 CODE_MACHINES_OFF while Code machines are off on the server. ${ATTACHMENTS_RULE}`,
    body: body(obj({ title: str, repoFullName: nullable(str), text: str, model: codeModel, keySource, attachments: attachmentIds }, [])),
    responses: { 200: ok(ref("CodeSession"), "Idempotent replay"), 201: ok(ref("CodeSession"), "Created") },
  }),
  get("gateway", "/api/v1/code/sessions/{id}", {
    tag: "code",
    summary: "Read a Code session with its messages and events",
    params: [pathParam("id"), query("limit", int), query("after", int), query("before", int)],
    responses: { 200: ok(ref("CodeSessionDetail")) },
  }),
  del("core", "/api/v1/code/sessions/{id}", {
    tag: "code",
    summary: "Delete a Code session",
    description: "Deletes the session with its messages, events, attached files and proposals. Nothing on GitHub changes. Works on every plan and while Code is off. 409 SESSION_BUSY while a run is active: stop it first.",
    params: [pathParam("id")],
    responses: { 204: noContent, 404: { description: "NOT_FOUND" }, 409: { description: "SESSION_BUSY" } },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/messages/stream", {
    tag: "code",
    summary: "Send a message and stream the run",
    description: `${MODEL_RULE} A model here becomes the session's model for this and later runs; without one the session keeps its model. ${KEY_RULE} It becomes the session's keySource; without one the session keeps its own. Without the AI transfer agreement: 403 CONSENT_REQUIRED, also in a session that began with it; a run that is going stops when the agreement is taken back. ${ATTACHMENTS_RULE} Frames are id: <seq> + data: <json> with the event kind in type. A status frame with phase network_blocked is sent once per blocked host per run. Before a run starts the plan's Code limit is checked (GET /api/v1/me/code-limits). Used up and no purchased credits left: the run ends with an error frame, code CODE_LIMIT_REACHED and details CodeLimitReached. The status frame with phase running and the done frame carry purchasedCredits true when the run takes purchased credits. 403 CODE_MACHINES_OFF while Code machines are off on the server.`,
    params: [pathParam("id")],
    body: body(obj({ text: str, model: codeModel, keySource, attachments: attachmentIds }, ["text"])),
    responses: { 200: sse({ event: any, network_blocked: ref("CodeNetworkBlocked") }, "Run events") },
  }),
  get("gateway", "/api/v1/code/sessions/{id}/stream/active", {
    tag: "code",
    summary: "Replay the session's active run stream",
    description: "Frames are id: <seq> + data: <json> with the event kind in type. 409 NO_ACTIVE_STREAM when no run is active.",
    params: [pathParam("id"), { name: "Last-Event-ID", in: "header", required: false, schema: str }],
    responses: { 200: sse({ event: any, network_blocked: ref("CodeNetworkBlocked") }, "Run events"), 409: { description: "NO_ACTIVE_STREAM" } },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/stream/cancel", {
    tag: "code",
    summary: "Stop the session's run",
    description: "Idempotent. 202 when a run was active and is stopped (outcome cancelled once it landed, else null). 200 when nothing runs: the last run's outcome, unchanged. Never 409.",
    params: [pathParam("id")],
    responses: {
      202: ok(obj({ id: uuid, status: str, ...RUN_OUTCOME }), "Accepted"),
      200: ok(obj({ id: uuid, status: str, ...RUN_OUTCOME }), "Nothing was running"),
      404: { description: "NOT_FOUND" },
    },
  }),
  get("gateway", "/api/v1/code/sessions/{id}/publish", {
    tag: "code",
    summary: "Read the session's pending publish",
    description: "The diff a run proposes to push. 404 NO_PUBLISH when the session has no publish.",
    params: [pathParam("id")],
    responses: { 200: ok(ref("CodePublish")), 404: { description: "NOT_FOUND or NO_PUBLISH" } },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/publish/approve", {
    tag: "code",
    summary: "Push the publish and open the pull request",
    description: "Needs an Idempotency-Key. Pushes the branch and opens the pull request once; a replay with the same key returns the stored publish. 404 NO_PUBLISH, 409 PUBLISH_NOT_PENDING once decided, 409 SESSION_BUSY while a run is active, 503 PUBLISH_UNAVAILABLE when publishing is not configured. 403 CODE_MACHINES_OFF while Code machines are off on the server.",
    params: [pathParam("id")],
    responses: { 200: ok(ref("CodePublish")), 404: { description: "NOT_FOUND or NO_PUBLISH" }, 409: { description: "PUBLISH_NOT_PENDING or SESSION_BUSY" } },
  }),
  post("gateway", "/api/v1/code/sessions/{id}/publish/discard", {
    tag: "code",
    summary: "Discard the session's pending publish",
    description: "Drops the proposed push; nothing reaches GitHub. 404 NO_PUBLISH, 409 PUBLISH_NOT_PENDING once decided, 409 SESSION_BUSY while a run is active.",
    params: [pathParam("id")],
    responses: { 200: ok(ref("CodePublish")), 404: { description: "NOT_FOUND or NO_PUBLISH" }, 409: { description: "PUBLISH_NOT_PENDING or SESSION_BUSY" } },
  }),
  get("gateway", "/api/v1/code/plugins", {
    tag: "code",
    summary: "List Code plugins with the caller's install state",
    responses: { 200: okList(ref("CodePlugin")) },
  }),
  ...(["install", "uninstall", "enable", "disable"] as const).map((action) => post("gateway", `/api/v1/code/plugins/{pluginId}/${action}`, {
    tag: "code",
    summary: `Plugin ${action}`,
    description: action === "enable"
      ? "Also the re-approval: stores the current permissions as granted, so reapprovalRequired becomes false. 409 NOT_INSTALLED before install."
      : action === "install" ? "Body {config} optional. Grants the current permissions." : "404 NOT_FOUND for an unknown plugin.",
    params: [pathParam("pluginId", str)],
    body: action === "install" ? body(closed({ config: { type: "object", additionalProperties: true } }, []), false) : undefined,
    responses: { 200: ok(ref("CodePlugin")) },
  })),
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
    ...RUN_OUTCOME,
    repoFullName: nullable(str),
    prUrl: nullable(str),
    conversationId: nullable(uuid),
    approvalId: nullable(uuid),
    model: { ...nullable(codeModel), description: "Model the session runs on. null for sessions made before models were stored." },
    keySource: { ...keySource, description: "What pays for the model of the next run." },
    path: str,
    createdAt: dateTime,
    updatedAt: dateTime,
};

const attachmentFields = {
  id: uuid,
  name: str,
  mediaType: str,
  kind: enumOf("image", "pdf", "text"),
  sizeBytes: int,
  createdAt: dateTime,
};
const attachment = obj(attachmentFields);
const attachmentUpload = obj({
  ...attachmentFields,
  maskedKinds, originalRemovedReason: { ...nullable(enumOf("RESIDENT_NUMBER", "SENSITIVE_NUMBER", "HOLDS_FILES")), description: "The PDF held a sensitive number, so only its masked text is kept: RESIDENT_NUMBER for registration numbers alone, else SENSITIVE_NUMBER. HOLDS_FILES: no number, but a file attached inside the PDF could not be read." },
});

const LIMIT_NAMES = ["FIVE_HOURS", "WEEK"];
const limitUse = obj({ limit: enumOf(...LIMIT_NAMES), usedPercent: { type: "integer", minimum: 0, maximum: 100 }, endsAt: nullable(dateTime) });

const codeKey = obj({
  company: enumOf(...KEY_COMPANIES),
  last4: str,
  savedAt: dateTime,
  status: { ...enumOf("OK", "REFUSED"), description: "REFUSED: the company refused it during a run. Saving a key again makes it OK." },
});

export const schemas = {
  CodeLimitReached: obj({
    limit: enumOf(...LIMIT_NAMES),
    reason: { ...enumOf("USED", "RUNNING"), description: "USED: the limit is used up. RUNNING: runs that are going hold the rest; try again when one ends, also with purchased credits." },
    opensAt: { ...nullable(dateTime), description: "When the limit opens again. null with reason RUNNING." },
    keySource: { ...keySource, description: "Which limits: of runs on credits or of runs on the user's own API key. RUNNING is only for CREDITS." },
  }),
  CodeKey: codeKey,
  CodeKeys: obj({
    available: bool,
    reason: { ...nullable(enumOf("NOT_AVAILABLE", "PLAN_REQUIRED", "TERMS_UPDATE_REQUIRED")), description: "Why own keys cannot be used now. TERMS_UPDATE_REQUIRED: the caller has not agreed to the terms that offer them." },
    keys: arr(ref("CodeKey")),
    companies: arr(obj({
      company: enumOf(...KEY_COMPANIES),
      models: arr(codeModel),
      defaultModel: nullable(codeModel),
      consentRequired: { ...bool, description: "true: agree before saving a key" },
      consentVersion: str,
    })),
    serverCreditsPer30Min: { ...int, description: "Credits as the app shows them that 30 minutes of server time cost, rounded up." },
  }),
  CodeLimits: obj({
    limits: arr(limitUse),
    ownKey: {
      ...nullable(obj({ limits: arr(limitUse), blocked: nullable(ref("CodeLimitReached")) })),
      description: "The limits of runs on an own API key, counted apart. null while own keys are not available to the caller.",
    },
    purchasedMicroCredits: { ...int, description: "Purchased credits left. Runs go on with them once a limit is used up." },
    blocked: { ...nullable(ref("CodeLimitReached")), description: "null also when a limit is used up and purchased credits are left." },
    codeEnabled: { ...bool, description: "false: opening a Code session is refused with CODE_UNAVAILABLE. The same on every plan." },
  }),
  CodeSession: obj(sessionFields),
  CodePublish: obj({
    id: uuid,
    status: enumOf("PENDING", "PUBLISHED", "DISCARDED", "FAILED"),
    repo: str,
    branch: str,
    baseBranch: str,
    commitSha: str,
    title: str,
    summary: str,
    files: arr(obj({
      path: str,
      status: enumOf("added", "modified", "deleted", "renamed"),
      added: int,
      removed: int,
    })),
    totals: obj({ files: int, added: int, removed: int }),
    diff: str,
    diffTruncated: bool,
    pullRequest: nullable(obj({ number: nullable(int), url: str })),
    publishedAs: nullable(enumOf("user", "app")),
    error: nullable(obj({ code: str, message: str })),
    createdAt: dateTime,
    publishedAt: nullable(dateTime),
  }),
  CodePlugin: obj({
    id: str,
    name: str,
    description: str,
    version: str,
    kind: enumOf("skill", "tools"),
    defaultInstalled: bool,
    requirements: arr(enumOf("config", "account", "consent")),
    installed: bool,
    enabled: bool,
    installedVersion: nullable(str),
    config: { type: "object", additionalProperties: true },
    ready: bool,
    permissions: { ...arr(enumOf("skills", "agents", "hooks", "commands", "rules")), description: "What the current version declares" },
    addedPermissions: { ...arr(str), description: "permissions the user has not granted yet" },
    reapprovalRequired: { ...bool, description: "Installed and addedPermissions is not empty. The plugin stays out of runs until POST .../enable." },
  }),
  CodeNetworkBlocked: obj({
    type: enumOf("status"),
    phase: enumOf("network_blocked"),
    host: { ...str, description: "The host the container tried to reach; not on the egress allowlist" },
    message: { ...str, description: "Korean fallback line; the app may show its own text keyed on phase" },
    seq: int,
    at: dateTime,
  }),
  CodeAttachment: attachment,
  CodeAttachmentUpload: attachmentUpload,
  CodeMessage: obj({
    id: uuid,
    role: enumOf("user", "assistant", "system"),
    body: str,
    attachments: { ...arr(ref("CodeAttachment")), description: "Files attached to this message" },
    createdAt: dateTime,
  }),
  CodeSessionDetail: obj({
    ...sessionFields,
    usedOwnKey: { ...bool, description: "true when a run of this session used the caller's own API key. Publishing such a session creates no career card." },
    messages: arr(ref("CodeMessage")),
    events: arr(any),
  }),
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
