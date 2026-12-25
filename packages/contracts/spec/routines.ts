import type { Route, Schema } from "./shared.ts";
import { get, post, patch, del, ok, obj, closed, arr, str, int, bool, uuid, dateTime, nullable, body, pathParam, enumOf } from "./shared.ts";

export const routes: Array<Route> = [
  get("core", "/api/v1/bots/{id}/routines", {
    tag: "bots",
    summary: "List a Bot's scheduled routines",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ routines: arr(obj({
      id: uuid,
      botId: uuid,
      kind: enumOf("look_around", "check"),
      intervalMinutes: enumOf(240, 720, 1440),
      enabled: bool,
      consecutiveFailures: int,
      disabledReason: nullable(str),
      lastRunAt: nullable(dateTime),
      nextRunAt: nullable(dateTime),
    })) })) },
  }),
  post("core", "/api/v1/bots/{id}/routines", {
    tag: "bots",
    summary: "Create or re-enable one routine for a Bot",
    params: [pathParam("id")],
    body: body(closed({
      kind: enumOf("look_around", "check"),
      intervalMinutes: enumOf(240, 720, 1440),
    }, ["kind", "intervalMinutes"])),
    responses: { 201: ok(obj({
      id: uuid,
      botId: uuid,
      kind: enumOf("look_around", "check"),
      intervalMinutes: enumOf(240, 720, 1440),
      enabled: bool,
      consecutiveFailures: int,
      disabledReason: nullable(str),
      lastRunAt: nullable(dateTime),
      nextRunAt: nullable(dateTime),
    })) },
  }),
  get("core", "/api/v1/bots/{id}/wakeups", {
    tag: "bots",
    summary: "List a Bot's recent routine and event wakeups",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ wakeups: arr(obj({
      id: uuid,
      routineId: nullable(uuid),
      source: enumOf("routine", "event", "proposed"),
      slotKey: str,
      scheduledFor: dateTime,
      status: enumOf("QUEUED", "RUNNING", "DONE", "SKIPPED", "FAILED", "CANCELED"),
      reason: nullable(str),
      note: { ...nullable(str), description: "proposed: what the Bot said it will check" },
      modelCalled: bool,
      jobId: nullable(uuid),
      createdAt: dateTime,
    })) })) },
  }),
  patch("core", "/api/v1/routines/{id}", {
    tag: "bots",
    summary: "Change a routine interval or turn it on/off",
    params: [pathParam("id")],
    body: body(closed({ intervalMinutes: enumOf(240, 720, 1440), enabled: bool })),
    responses: { 200: ok(obj({
      id: uuid,
      botId: uuid,
      kind: enumOf("look_around", "check"),
      intervalMinutes: enumOf(240, 720, 1440),
      enabled: bool,
      consecutiveFailures: int,
      disabledReason: nullable(str),
      lastRunAt: nullable(dateTime),
      nextRunAt: nullable(dateTime),
    })) },
  }),
  del("core", "/api/v1/routines/{id}", {
    tag: "bots",
    summary: "Delete a routine",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ deleted: bool })) },
  }),
  del("core", "/api/v1/me/suggestions/{id}", {
    tag: "bots",
    summary: "Delete a routine suggestion",
    description: "Removes the suggestion and its text. The same item is not suggested again for 30 days.",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ deleted: bool })), 404: { description: "NOT_FOUND" } },
  }),
  post("core", "/api/v1/me/suggestions/{id}/dismiss", {
    tag: "bots",
    summary: "Dismiss a routine suggestion for 30 days",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ id: uuid, status: enumOf("dismissed") })) },
  }),
  post("core", "/api/v1/me/suggestions/{id}/done", {
    tag: "bots",
    summary: "Mark a routine suggestion done",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ id: uuid, status: enumOf("done") })) },
  }),
  post("core", "/api/v1/me/followups/{id}/cancel", {
    tag: "bots",
    summary: "Cancel a schedule the user approved",
    description: "Idempotent: a canceled one answers the same 200. 409 INVALID_TRANSITION once it runs or ran. 404 when it is not the caller's proposed wakeup.",
    params: [pathParam("id")],
    responses: {
      200: ok(obj({ id: uuid, status: enumOf("CANCELED") })),
      404: { description: "NOT_FOUND" },
      409: { description: "INVALID_TRANSITION" },
    },
  }),
];

export const schemas: Record<string, Schema> = {};
