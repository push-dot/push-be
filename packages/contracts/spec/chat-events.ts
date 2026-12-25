import type { Schema } from "./shared.ts";
import { ref, nullable, obj, arr, str, int, uuid, dateTime, enumOf } from "./shared.ts";

const seq = { type: "integer", description: "chat_events id; send back as ?after= or Last-Event-ID to resume" };
const at = { ...dateTime, description: "When the event was stored" };
const turn = { type: "string", description: "Opaque. Every frame of one run has the same value." };
const sseError = obj({
  code: {
    ...enumOf("NOT_CONFIGURED", "PROVIDER_ERROR", "INTERNAL", "JOB_FAILED"),
    description: "NOT_CONFIGURED: OPENROUTER_API_KEY is missing (message is \"managed AI is not configured\"); the job fails once and is not retried. PROVIDER_ERROR: the model call failed or the answer was unreadable; the job fails once and is not retried. details.cause says why a failed call failed: auth (provider 401/403, a key problem), credit (402, provider balance), not_found (404, unknown model), rate_limit (429), upstream (anything else, including timeouts and 5xx); details.providerStatus is the provider HTTP status or null, with details.provider and details.model. No key, token or request text is in details. INTERNAL: the tool loop hit its step limit (stored, not retried) or the gateway poll failed (that frame has no seq). JOB_FAILED: the job ended without writing its own terminal event, for example its worker died; the database wrote this one.",
  },
  message: str,
  details: nullable({ type: "object", additionalProperties: true }),
}, ["code", "message"]);
const statusOf = (fields: Record<string, Schema>): Schema => obj({ type: enumOf("status"), text: str, ...fields, seq });
const since = { ...dateTime, description: "When the run was queued. For waiting: when the card asked." };
/** What a run is doing. The newest status with a phase is the current one. */
export const statusPhases: Array<Schema> = [
  statusOf({ phase: enumOf("queued"), since, ahead: { ...int, description: "In a bot thread, the caller's chat runs queued or running before this one (the bot state's queue position). 0 elsewhere" } }),
  statusOf({ phase: enumOf("thinking", "working"), since }),
  statusOf({ phase: enumOf("waiting"), since, for: enumOf("answer", "confirm"), cardId: uuid }),
];
const materialSource = obj({
  kind: enumOf("file", "document", "posting", "link"),
  id: uuid,
  title: str,
}, ["kind", "id", "title"]);
const CARD_KINDS = ["approval", "choice", "plan", "paper", "todo", "diff", "fit", "result"];
/** On every route that returns frames: the A2UI version of the a2ui frames' messages. */
export const a2uiVersionHeader = {
  name: "A2UI-Version",
  in: "header",
  required: false,
  schema: enumOf("1.0", "v0.9.1"),
  description: "The A2UI version of the messages in every a2ui frame: 1.0 (iOS and web) or v0.9.1 (Android). Absent or any other value is v0.9.1. The frame around the messages is the same for both.",
};
const a2uiMessage = {
  type: "object",
  additionalProperties: true,
  description: "One A2UI message of the Push catalog (catalogId https://push.app/a2ui/catalogs/push/v1/catalog.json), in the version the request's A2UI-Version names. v0.9.1: packages/contracts/a2ui/push-catalog.json with the spec in packages/contracts/a2ui/spec; 1.0: push-catalog.v1.json with spec/v1.0. One wire frame per card case: packages/contracts/a2ui/fixtures (v0.9.1) and fixtures/v1.0.",
};
export const chatEvents = {
  status: { anyOf: [statusOf({}), ...statusPhases] },
  token: obj({ type: enumOf("token"), text: str, seq }),
  think: obj({
    type: enumOf("think"),
    seconds: { ...int, minimum: 1, description: "How long the model step took. Nearest second, then at least 1. No text and no chain-of-thought." },
    phase: { type: "string", description: "Resume phase id (analyze, strategy, craft, review, blueprints). The app does not render it." },
    seq,
  }, ["type", "seconds", "phase", "seq"]),
  tool: obj({
    type: enumOf("tool"),
    name: str,
    state: { ...enumOf("run", "ok", "err", "wait"), description: "run is sent just before the tool executes, then ok or err. wait is the approval pause." },
    summary: str,
    tier: enumOf("READ", "EXTERNAL_READ", "SAFE_WRITE", "RISKY_WRITE"),
    result: { type: "object", additionalProperties: true, description: "What the tool returned: an object, with error when it failed" },
    target: { type: "string", description: "What the tool worked on, e.g. a file name or 회사 · 직무" },
    resultLine: { type: "string", description: "One-line outcome shown under the tool line" },
    extra: { ...arr(str), description: "Detail lines the client folds as +N줄" },
    label: { type: "string", description: "What the step is called on the status line" },
    status: { ...enumOf("running", "waiting", "done", "failed", "cancelled"), description: "state in words. cancelled: the user declined the card; state is err then, and nothing failed." },
    startedAt: dateTime,
    endedAt: dateTime,
    warning: { type: "string", description: "Set when a READ tool failed with TOOL_FAILED and was retried once (state is ok or err after the retry)" },
    seq,
  }, ["type", "name", "state", "summary", "seq"]),
  a2ui: obj({
    type: enumOf("a2ui"),
    kind: {
      ...enumOf(...CARD_KINDS),
      description: "The card the surface draws. approval and choice take an answer: POST .../approvals/{surfaceId} with the optionId and optionIds the surface's answer action carries.",
    },
    surfaceId: {
      type: "string",
      description: "The client upserts by this id. approval and choice: the approval id. plan, paper, todo: {kind}:{id}:{turn}, so a later frame of the same turn replaces the surface in place. fit, diff, result: an id stored with the row. The transcript returns the same id as the stream.",
    },
    messages: {
      ...arr(a2uiMessage),
      description: "A full snapshot: createSurface, updateComponents, updateDataModel. A client that already has the surface drops createSurface and applies the rest. An answered card replays with /open false and /picked set.",
    },
    seq,
  }, ["type", "kind", "surfaceId", "messages", "seq"]),
  file: obj({
    type: enumOf("file"),
    name: { type: "string", description: "Never a .md name. A new turn does not emit a file event; replay drops a stored markdown file event." },
    mime: { type: "string", description: "Never text/markdown." },
    fileId: str,
    documentId: { type: "string", description: "Empty string when the document was not synced" },
    downloadUrl: { type: "string", description: "Relative to /api/v1, e.g. /conversations/{id}/artifacts/{name}" },
    seq,
  }),
  codeSession: obj({
    type: enumOf("codeSession"),
    sessionId: str,
    title: str,
    status: enumOf("creating", "ready", "active", "failed", "archived"),
    repo: obj({ owner: str, name: str, ref: str }),
    createdAt: dateTime,
    seq,
  }, ["type", "sessionId", "title", "status", "createdAt", "seq"]),
  done: obj({
    type: enumOf("done"),
    operation: nullable(ref("Operation")),
    awaiting: enumOf("approval", "choice"),
    sources: {
      ...arr(materialSource),
      description: "Materials this turn read or saved, first use, at most 5. Omitted when empty. A link title is the page read after redirects.",
    },
    seq,
  }, ["type", "operation", "seq"]),
  error: obj({ type: enumOf("error"), error: sseError, seq }, ["type", "error"]),
  notice: obj({
    type: enumOf("notice"),
    text: { type: "string", description: "One line naming the step that failed while the run went on, e.g. 방향 검증에서 문제가 생겼어요" },
    seq,
  }),
  cancelled: obj({
    type: enumOf("cancelled"),
    resumable: { type: "boolean", description: "True when a document flow is active and the next message continues it. The stream sends false for an event stored before this field; GET .../turns returns that event as stored, without it." },
    seq,
  }, ["type", "seq"]),
};
const schemaList = (value: unknown): Array<Schema> => (Array.isArray(value) ? value.filter(isSchema) : []);
const isSchema = (value: unknown): value is Schema => typeof value === "object" && value !== null && !Array.isArray(value);
const variantKey = (event: Schema): "oneOf" | "anyOf" | undefined => {
  if (event.oneOf) {return "oneOf";}
  return event.anyOf ? "anyOf" : undefined;
};
/** A stored frame as a stream sends it. A frame without a required seq is the gateway's own error and has no stamp. */
export const stamped = (event: Schema): Schema => {
  const key = variantKey(event);
  if (key) {return { ...event, [key]: schemaList(event[key]).map(stamped) };}
  const properties = isSchema(event.properties) ? event.properties : undefined;
  const required = Array.isArray(event.required) ? event.required.filter((name) => typeof name === "string") : [];
  return {
    ...event,
    properties: { ...properties, at, turn },
    required: required.includes("seq") ? [...required, "at", "turn"] : required,
  };
};
