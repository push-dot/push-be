import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import type { Ctx } from "../types.ts";
import { ensureThread } from "./bot-chat.ts";
import { ensureEventTriggers } from "./event-triggers.ts";
import { botIdOf, isInterval, isRoutineKind, ROUTINE_KINDS, auditDelete } from "./routine-shared.ts";
import type { Interval, RoutineKind } from "./routine-shared.ts";
import { proposeFollowup, cancelFollowup, listWakeups } from "./followups.ts";
import { setSuggestionStatus, deleteSuggestion } from "./suggestions.ts";

const routineDto = (row: Row) => ({
  id: String(row.id),
  botId: String(row.bot_id),
  kind: String(row.kind),
  intervalMinutes: Number(row.interval_minutes),
  enabled: row.enabled === true || row.enabled === "t",
  consecutiveFailures: Number(row.consecutive_failures ?? 0),
  disabledReason: row.disabled_reason ?? null,
  lastRunAt: row.last_run_at ?? null,
  nextRunAt: row.next_run_at ?? null,
});

const listRoutines = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const rows = await query(ctx.deps.query,
    "SELECT * FROM bot_routines WHERE bot_id = $1 ORDER BY kind", [botId]);
  return data(200, { routines: rows.rows.map(routineDto) }, ctx.rid);
};

const intervalOf = (value: unknown): Interval => {
  const interval = Number(value);
  if (!isInterval(interval)) {
    throw fieldError("intervalMinutes", "must be 240, 720 or 1440");
  }
  return interval;
};

const createRoutine = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const { values } = await strictBody(ctx.request, {
    kind: { kind: "str", required: true },
    intervalMinutes: { kind: "int", required: true },
  });
  const rawKind = String(values.kind);
  if (!isRoutineKind(rawKind)) {
    throw fieldError("kind", `must be one of ${ROUTINE_KINDS.join(", ")}`);
  }
  const kind: RoutineKind = rawKind;
  const interval = intervalOf(values.intervalMinutes);
  const now = ctx.now.toISOString();
  await ensureThread(ctx, botId);
  const row = await one(ctx.deps.query,
    `INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (bot_id, kind) DO UPDATE SET interval_minutes = EXCLUDED.interval_minutes,
       enabled = true, disabled_reason = NULL, consecutive_failures = 0, updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [ctx.user.id, botId, kind, interval, now]);
  await ensureEventTriggers(ctx.deps.query, botId);
  if (!row) {throw new HttpError(500, "INTERNAL", "routine was not written");}
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "bot.routine.created",
    trigger: "user",
    step: "createRoutine",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: String(row.id),
    args: { kind, intervalMinutes: interval },
  });
  return data(201, routineDto(row), ctx.rid);
};

const ownRoutine = async (ctx: Ctx, rawId: string): Promise<Row> => {
  const row = await one(ctx.deps.query,
    "SELECT * FROM bot_routines WHERE id = $1 AND user_id = $2", [rawId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return row;
};

const patchRoutine = async (ctx: Ctx, rawId: string): Promise<Response> => {
  await ownRoutine(ctx, rawId);
  const { values, present } = await strictBody(ctx.request, {
    intervalMinutes: { kind: "int" },
    enabled: { kind: "bool" },
  });
  const interval = present.has("intervalMinutes") ? intervalOf(values.intervalMinutes) : null;
  const enabled = present.has("enabled") ? values.enabled === true : null;
  if (interval === null && enabled === null) {throw fieldError("intervalMinutes", "nothing to update");}
  const row = await one(ctx.deps.query,
    `UPDATE bot_routines SET
       interval_minutes = COALESCE($3, interval_minutes),
       enabled = COALESCE($4, enabled),
       disabled_reason = CASE WHEN $4 = true THEN NULL ELSE disabled_reason END,
       consecutive_failures = CASE WHEN $4 = true THEN 0 ELSE consecutive_failures END,
       updated_at = $5
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [rawId, ctx.user.id, interval, enabled, ctx.now.toISOString()]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "bot.routine.updated",
    trigger: "user",
    step: "patchRoutine",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: rawId,
    args: { intervalMinutes: interval, enabled },
  });
  return data(200, routineDto(row), ctx.rid);
};

const deleteRoutine = async (ctx: Ctx, rawId: string): Promise<Response> => {
  await ownRoutine(ctx, rawId);
  await query(ctx.deps.query, "DELETE FROM bot_routines WHERE id = $1 AND user_id = $2", [rawId, ctx.user.id]);
  await auditDelete(ctx, "bot.routine.deleted", "deleteRoutine", rawId);
  return data(200, { deleted: true }, ctx.rid);
};

const deleteTask = async (ctx: Ctx, rawId: string): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  // Its events go with it (ON DELETE CASCADE).
  const row = await one(ctx.deps.query, "DELETE FROM bot_tasks WHERE id = $1 AND user_id = $2 RETURNING id", [id, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  await auditDelete(ctx, "bot.task.deleted", "deleteTask", id);
  return data(200, { deleted: true }, ctx.rid);
};

export const dispatchRoutines = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const followups = path.match(/^\/api\/v1\/internal\/bots\/([^/]+)\/followups$/);
  if (followups && ctx.request.method === "POST") {return proposeFollowup(ctx, followups[1]);}
  const cancel = path.match(/^\/api\/v1\/me\/followups\/([^/]+)\/cancel$/);
  if (cancel && ctx.request.method === "POST") {return cancelFollowup(ctx, cancel[1]);}
  const suggestion = path.match(/^\/api\/v1\/me\/suggestions\/([^/]+)\/(dismiss|done)$/);
  if (suggestion && ctx.request.method === "POST") {
    return setSuggestionStatus(ctx, suggestion[1], suggestion[2] === "done" ? "done" : "dismissed");
  }
  const owned = path.match(/^\/api\/v1\/me\/(suggestions|tasks)\/([^/]+)$/);
  if (owned && ctx.request.method === "DELETE") {
    return owned[1] === "tasks" ? deleteTask(ctx, owned[2]) : deleteSuggestion(ctx, owned[2]);
  }
  const collection = path.match(/^\/api\/v1\/bots\/([^/]+)\/routines$/);
  if (collection) {
    if (ctx.request.method === "GET") {return listRoutines(ctx, collection[1]);}
    if (ctx.request.method === "POST") {return createRoutine(ctx, collection[1]);}
    return null;
  }
  const wakeups = path.match(/^\/api\/v1\/bots\/([^/]+)\/wakeups$/);
  if (wakeups && ctx.request.method === "GET") {return listWakeups(ctx, wakeups[1]);}
  const item = path.match(/^\/api\/v1\/routines\/([^/]+)$/);
  if (item) {
    if (ctx.request.method === "PATCH") {return patchRoutine(ctx, item[1]);}
    if (ctx.request.method === "DELETE") {return deleteRoutine(ctx, item[1]);}
  }
  return null;
};

