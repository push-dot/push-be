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

export const routes: Array<Route> = [
  get("gateway", "/api/v1/code/sessions", {
    tag: "code",
    summary: "List Code sessions",
    params: [query("limit", int, "1-100, default 50")],
    responses: { 200: okList(ref("CodeSession")) },
  }),
  post("gateway", "/api/v1/code/sessions", {
    tag: "code",
    summary: "Create a Code session",
    description: `${MODEL_RULE} Without model the session takes the plan default: PRO anthropic/claude-sonnet-5-5, ULTRA anthropic/claude-opus-5-5. text, when set, starts the first run.`,
    body: body(obj({ title: str, repoFullName: nullable(str), text: str, model: codeModel }, [])),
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
    description: `${MODEL_RULE} A model here becomes the session's model for this and later runs; without one the session keeps its model.`,
    params: [pathParam("id")],
    body: body(obj({ text: str, model: codeModel }, ["text"])),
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

export const schemas = {
  CodeSession: obj(sessionFields),
  CodeSessionDetail: obj({ ...sessionFields, messages: arr(any), events: arr(any) }),
};
