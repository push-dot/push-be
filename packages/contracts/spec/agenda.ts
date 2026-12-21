import type { Route } from "./shared.ts";
import { get, post, ref, obj, closed, str, int, uuid, dateTime, nullable, enumOf, arr, body, ok, pathParam, query } from "./shared.ts";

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
  AgendaItem: {
    description: "One thing to look at. Never carries a secure-input value.",
    oneOf: [
      obj({ source: tag("task"), id: uuid, title: str, ...placed, task: ref("BotTask") }),
      obj({ source: tag("operation"), id: uuid, title: str, ...placed, operation: ref("Operation") }),
      obj({ source: tag("vault_request"), id: uuid, title: str, ...placed, expiresAt: nullable(dateTime), frame: ref("VaultRequestFrame") }),
      obj({ source: tag("application_check"), id: { ...str, description: "<applicationId>:<itemKey>" }, title: str, ...placed, applicationId: uuid, company: str }),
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
    description: "Reads bot tasks, operations, open vault requests and application checklists; stores nothing. tab=all gives the first 5 of each section with no cursor; a section tab pages that section. done_today is the Asia/Seoul day. Answer or dismiss an item through its own route (operations input/cancel, vault secrets/secrets cancel/secret-use, me/tasks status). application_check items are read-only.",
    planned: true,
    params: [
      query("tab", { ...enumOf("all", "needs_me", "in_progress", "done_today"), default: "all" }),
      query("limit", { type: "integer", minimum: 1, maximum: 100, default: 20 }, "Rows per page of a section tab"),
      query("cursor", str, "Opaque cursor from the section's nextCursor"),
    ],
    responses: { 200: ok(ref("AgendaPage")), 400: { description: "VALIDATION_ERROR" } },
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