import type { Route } from "./shared.ts";
import { get, post, del, bool, ref, obj, closed, str, int, uuid, dateTime, nullable, enumOf, arr, body, ok, pathParam, query } from "./shared.ts";

const section = enumOf("needs_me", "in_progress", "done_today");
const taskStatus = enumOf("open", "waiting", "done", "canceled");
const placed = { section, at: { ...dateTime, description: "Sort key, newest first inside a section" } };
const tag = (name: string) => ({ type: "string", const: name });

export const schemas = {
  BotTask: obj({
    id: uuid,
    title: str,
    status: taskStatus,
    revision: int,
    botId: nullable(uuid),
    conversationId: nullable(uuid),
    applicationId: nullable(uuid),
    dueAt: nullable(dateTime),
    waitingSince: nullable(dateTime),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  AgendaSuggestion: obj({
    id: uuid,
    itemKey: { ...str, description: "Send this to POST /api/v1/me/suggestion-outcomes to record accepted or started" },
    title: str,
    body: { ...str, description: "Korean text written for the user; may be empty" },
    botId: nullable(uuid),
    sourceKind: nullable(str),
    sourceId: nullable(str),
    createdAt: dateTime,
    updatedAt: dateTime,
    actions: arr(obj({ id: enumOf("done", "dismiss"), label: str, method: enumOf("POST"), path: str })),
  }),
  AgendaItem: {
    description: "One thing to look at. Never carries a secure-input value.",
    oneOf: [
      obj({ source: tag("task"), id: uuid, title: str, ...placed, task: ref("BotTask") }),
      obj({ source: tag("operation"), id: uuid, title: str, ...placed, operation: ref("Operation") }),
      obj({ source: tag("vault_request"), id: uuid, title: str, ...placed, expiresAt: nullable(dateTime), frame: ref("VaultRequestFrame") }),
      obj({ source: tag("application_check"), id: { ...str, description: "<applicationId>:<itemKey>" }, title: str, ...placed, applicationId: uuid, company: str }),
      obj({ source: tag("suggestion"), id: uuid, title: str, ...placed, suggestion: ref("AgendaSuggestion") }),
    ],
  },
  AgendaPage: obj({
    counts: obj({ needsMe: int, inProgress: int, doneToday: int }),
    sections: arr(obj({ section, items: arr(ref("AgendaItem")), nextCursor: nullable(str) })),
  }),
};

export const routes: Array<Route> = [
  get("core", "/api/v1/me/agenda", {
    tag: "me",
    summary: "What needs me, what is running, what finished today",
    description: "Reads bot tasks, operations, open vault requests, application checklists and active bot suggestions; stores nothing. tab=all gives the first 5 of each section with no cursor; a section tab pages that section. done_today is the Asia/Seoul day. Answer or dismiss an item through its own route (operations input/cancel, vault secrets/secrets cancel/secret-use, me/tasks status). application_check items are read-only. suggestion items are in needs_me while active; their actions (done, dismiss) are the suggestion routes, and once done or dismissed they leave the agenda. Record accepted or started with POST /api/v1/me/suggestion-outcomes using suggestion.itemKey. Every item title is text for the user, never a type code: Korean by default, English when Accept-Language starts with en (or, with no Accept-Language, when the user's locale is en). Chat turns (CHAT_MESSAGE operations) are never listed or counted; the chat shows their progress.",
    params: [
      query("tab", { ...enumOf("all", "needs_me", "in_progress", "done_today"), default: "all" }),
      query("limit", { type: "integer", minimum: 1, maximum: 100, default: 20 }, "Rows per page of a section tab"),
      query("cursor", str, "Opaque cursor from the section's nextCursor"),
    ],
    responses: { 200: ok(ref("AgendaPage")), 400: { description: "VALIDATION_ERROR" } },
  }),
  del("core", "/api/v1/me/tasks/{id}", {
    tag: "me",
    summary: "Delete a bot task",
    description: "Removes the task and its events.",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ deleted: bool })), 404: { description: "NOT_FOUND" } },
  }),
  post("ai", "/api/v1/me/tasks/{id}/status", {
    tag: "me",
    summary: "Move a bot task: reopen, retry, stop or finish",
    description: "open reopens (also from done or canceled), canceled stops, done finishes. The status the task already has answers 200 unchanged true with no revision check, so a repeat is safe. Any 409: reload the list.",
    params: [pathParam("id")],
    body: body(closed({ status: enumOf("open", "done", "canceled"), expectedRevision: int })),
    responses: {
      200: ok(obj({ task: ref("BotTask"), unchanged: { type: "boolean" } })),
      404: { description: "NOT_FOUND" },
      409: { description: "INVALID_TRANSITION, REVISION_CONFLICT with details.currentRevision, or TASK_BLOCKED with details.blockers (open approvals, running jobs or future events)" },
    },
  }),
];