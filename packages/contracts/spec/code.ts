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
    description: `${MODEL_RULE} Without model the session takes the plan default: PRO anthropic/claude-sonnet-5-5, ULTRA anthropic/claude-opus-5-5. text, when set, starts the first run. ${ATTACHMENTS_RULE}`,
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
    description: `${MODEL_RULE} A model here becomes the session's model for this and later runs; without one the session keeps its model. ${ATTACHMENTS_RULE}`,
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
};
