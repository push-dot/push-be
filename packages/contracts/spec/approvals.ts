import type { Route, Schema } from "./shared.ts";
import {
  get, post, ref, nullable, obj, closed, arr, str, int, bool, uuid, dateTime, any, enumOf, body, ok, okPage, sse, query, pageParams,
} from "./shared.ts";
import { id } from "./conversations.ts";

const opEvent =(payload: Schema): Schema => obj({ operationId: uuid, sequence: int, payload });

export const routes: Array<Route> = [
  get("ai", "/api/v1/approvals", {
    tag: "approvals",
    summary: "List approvals",
    params: [
      ...pageParams,
      query("applicationId", uuid),
      query("status", enumOf("PENDING", "APPROVED", "DENIED", "EXPIRED", "CONSUMED")),
    ],
    responses: { 200: okPage(ref("Approval")) },
  }),
  post("ai", "/api/v1/approvals", {
    tag: "approvals",
    summary: "Request an approval",
    description: "Hashes the current target so a later change makes the approval stale. Expires after the default TTL.",
    body: body(closed({
      kind: enumOf("EVIDENCE_USE", "DOCUMENT_FINALIZE", "APPLICATION_SUBMIT", "CLI_EXECUTE"),
      applicationId: nullable(uuid),
      targetId: uuid,
      targetRevision: nullable(int),
    }, ["kind", "targetId"])),
    responses: { 201: ok(ref("Approval"), "Created") },
  }),
  get("ai", "/api/v1/approvals/{id}", {
    tag: "approvals",
    summary: "Get an approval with its target summary",
    params: [id],
    responses: { 200: ok(obj({ approval: ref("Approval"), target: ref("ConversationsApprovalTarget") })) },
  }),
  post("ai", "/api/v1/approvals/{id}/decision", {
    tag: "approvals",
    summary: "Approve or deny",
    description: "Only EVIDENCE_USE, DOCUMENT_FINALIZE, APPLICATION_SUBMIT, CLI_EXECUTE approvals; chat cards use POST /conversations/{id}/approvals/{approvalId}. An expired approval is marked EXPIRED and the call fails.",
    params: [id],
    body: body(closed({ expectedRevision: int, decision: enumOf("APPROVED", "DENIED") })),
    responses: { 200: ok(ref("Approval")) },
  }),
  get("ai", "/api/v1/operations/{id}", {
    tag: "operations",
    summary: "Get an operation",
    params: [id],
    responses: { 200: ok(ref("Operation")) },
  }),
  get("ai", "/api/v1/operations/{id}/events", {
    tag: "operations",
    summary: "Operation state snapshot as SSE",
    description: "One-shot, not a live feed: emits progress, then result or error when terminal, then closes. Frames use `event: <name>` and `id: <operationId>:<sequence>`; data is {operationId, sequence, payload}. Poll to observe later transitions.",
    params: [id],
    responses: {
      200: sse({
        progress: ref("ConversationsOperationEventProgress"),
        result: ref("ConversationsOperationEventResult"),
        error: ref("ConversationsOperationEventError"),
      }, "Operation snapshot"),
    },
  }),
  post("ai", "/api/v1/operations/{id}/input", {
    tag: "operations",
    summary: "Submit input to an operation awaiting it",
    description: "Only when status is NEEDS_INPUT. inputRequest.code HANDOVER (type BROWSER_HANDOVER): send fields {done: true} after the person finished the browser step; the operation becomes SUCCEEDED and the browser is handed back. Only the operation's user can finish it. An expired handover is FAILED with error HANDOVER_EXPIRED.",
    params: [id],
    body: body(closed({
      fields: { type: "object", additionalProperties: { anyOf: [str, bool] }, default: {} },
      sourceId: nullable(uuid),
    }, [])),
    responses: {
      200: ok(ref("Operation")),
      400: { description: "VALIDATION_ERROR: a bad field; details.field fields.done when done is not true" },
      404: { description: "NOT_FOUND: no such operation for the caller" },
      409: { description: "INVALID_TRANSITION: not waiting for input, or already finished" },
    },
  }),
  post("ai", "/api/v1/operations/{id}/cancel", {
    tag: "operations",
    summary: "Cancel an operation",
    description: "Idempotent. 202 when the operation was still queued, running or waiting: it is cancelled now. 200 when it had already ended: nothing changes and outcome is the one it ended with.",
    params: [id],
    responses: {
      202: ok(ref("Operation"), "Accepted: the run was active and is cancelled"),
      200: ok(ref("Operation"), "Already ended; unchanged"),
      404: { description: "NOT_FOUND: no such operation for the caller" },
    },
  }),
];

export const schemas = {
  Approval: obj({
    id: uuid,
    revision: int,
    kind: { type: "string", description: "EVIDENCE_USE, DOCUMENT_FINALIZE, APPLICATION_SUBMIT, CLI_EXECUTE; chat cards appear as TOOL_ACTION, DOCUMENT_EDIT, RESUME_GATE, EMPLOYER_GATE" },
    applicationId: nullable(uuid),
    targetId: uuid,
    targetRevision: nullable(int),
    payloadHash: str,
    status: { type: "string", description: "PENDING, APPROVED, DENIED, EXPIRED, CONSUMED (chat cards may be REJECTED)" },
    expiresAt: nullable(dateTime),
    decidedAt: nullable(dateTime),
    consumedAt: nullable(dateTime),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  ConversationsApprovalTarget: {
    description: "Empty object when the target is gone or the kind has no summary",
    anyOf: [
      obj({ type: enumOf("EVIDENCE"), id: uuid, title: str, kind: str }),
      obj({ type: enumOf("DOCUMENT_VERSION"), id: uuid, documentId: uuid, number: int }),
      obj({ type: enumOf("SUBMISSION_DRAFT"), id: uuid, mode: str, documentVersionIds: arr(uuid) }),
      obj({
        type: enumOf("CLI_RUN"),
        id: uuid,
        provider: str,
        workingDirectory: str,
        executable: str,
        arguments: arr(str),
        prompt: str,
      }),
      { type: "object", additionalProperties: false },
    ],
  },
  Operation: obj({
    id: uuid,
    type: { type: "string", description: "EVIDENCE_IMPORT, JOB_ANALYSIS, DOCUMENT_GENERATE, DOCUMENT_REVISE, PROJECT_BLUEPRINTS, PROJECT_VERIFY, INTERVIEW_PREPARE, RESUME_WORKFLOW, AI_GENERATE, CHAT_MESSAGE, GOOGLE_SYNC, APPLICATION_SUBMIT, BROWSER_HANDOVER" },
    applicationId: nullable(uuid),
    status: enumOf("QUEUED", "RUNNING", "NEEDS_INPUT", "SUCCEEDED", "FAILED", "CANCELLED"),
    progress: nullable(int),
    result: nullable(obj({ kind: str, value: any })),
    error: nullable(ref("ConversationsOperationError")),
    inputRequest: nullable(obj({
      code: { type: "string", description: "HANDOVER: a person finishes a browser step (fields [{name: done, type: BOOLEAN}]). Evidence import uses its own codes." },
      message: str,
      fields: arr(obj({ name: str, label: str, type: str })),
    })),
    outcome: nullable(ref("RunOutcome")),
    endedAt: { ...nullable(dateTime), description: "When outcome was set; null while outcome is null" },
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  ConversationsOperationError: obj({ code: str, message: str, retryable: bool }),
  ConversationsOperationEventProgress: opEvent(obj({ status: str, progress: nullable(int), step: str })),
  ConversationsOperationEventResult: opEvent({ ...any, description: "Operation result.value" }),
  ConversationsOperationEventError: opEvent(nullable(ref("ConversationsOperationError"))),
};
