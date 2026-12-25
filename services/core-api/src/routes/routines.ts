import { recordAuditEvent } from "../audit.ts";
import { parseTimeField, strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Query, Row, Transaction } from "../db.ts";
import { HttpError, data, fieldError, requireUuid, uuid5Url } from "../http.ts";
import { tellFollowup, withDispatcher } from "../jobs/enqueue.ts";
import { termsSql } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { enqueueResumeJob } from "../ai-jobs.ts";
import { asJsonObject } from "../json.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import { ensureThread } from "./bot-chat.ts";
import { recordCheckFeedback } from "./check-feedback.ts";
import { ensureEventTriggers } from "./event-triggers.ts";

export const ROUTINE_INTERVALS = [240, 720, 1440] as const;
export const ROUTINE_KINDS = ["look_around", "check"] as const;
type RoutineKind = (typeof ROUTINE_KINDS)[number];
type Interval = (typeof ROUTINE_INTERVALS)[number];

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CRON_MINUTE = 15;
const GRACE_MS = 10 * 60 * 1000;
const MAX_CANDIDATES = 20;

const CHECK_LIMIT = { FREE: 2, BASIC: 2, PRO: 6, ULTRA: 24 } as const;

const FOLLOWUP_PENDING_LIMIT = 5;
const FOLLOWUP_DAILY_LIMIT = 10;
const FOLLOWUP_MIN_MS = 5 * 60 * 1000;
const FOLLOWUP_MAX_MS = 30 * DAY_MS;

const inTransactionOf = (ctx: Ctx): Transaction =>
  ctx.deps.transaction ?? ((work) => work(ctx.deps.query));

const isPlan = (value: string): value is keyof typeof CHECK_LIMIT => value in CHECK_LIMIT;

const isRoutineKind = (value: string): value is RoutineKind =>
  (ROUTINE_KINDS as ReadonlyArray<string>).includes(value);

const routineKindOf = (value: string): RoutineKind => {
  if (!isRoutineKind(value)) {throw new Error(`unknown routine kind ${value}`);}
  return value;
};

const isInterval = (value: number): value is Interval =>
  (ROUTINE_INTERVALS as ReadonlyArray<number>).includes(value);
const kstDay = (now: Date): string => new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
const kstMinutes = (now: Date): number => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return kst.getUTCHours() * 60 + kst.getUTCMinutes();
};

type Slot = { slotKey: string; scheduledFor: Date };

/** Slots are anchored to the hourly cron's minute, so a :15 run is never late. */
export const routineSlot = (kind: RoutineKind, intervalMinutes: number, now: Date): Slot | null => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  const minutes = kstMinutes(now);
  let slots: Array<number>;
  if (kind === "look_around") {
    // O-141: only 08:00 and 13:00 KST. The cron fires at :15.
    slots = [8 * 60 + CRON_MINUTE, 13 * 60 + CRON_MINUTE];
  } else {
    const interval = isInterval(intervalMinutes) ? intervalMinutes : 1440;
    slots = [];
    for (let at = CRON_MINUTE; at < 24 * 60; at += interval) {slots.push(at);}
  }
  const due = slots.filter((at) => at <= minutes).pop();
  // A caller may run at the top of the hour (08:00) before the cron's :15 slot.
  // Treat a slot up to CRON_MINUTE away as the current one; the unique slot key
  // still makes the top-of-hour run and the cron run one wakeup.
  const upcoming = slots.find((at) => at > minutes);
  const picked = upcoming !== undefined && upcoming - minutes <= CRON_MINUTE ? upcoming : due;
  if (picked === undefined) {return null;}
  const day = kst.toISOString().slice(0, 10);
  const hour = Math.floor(picked / 60);
  const minute = picked % 60;
  const scheduledFor = new Date(Date.UTC(
    kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate(), hour, minute,
  ) - KST_OFFSET_MS);
  const slotKey = `${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return { slotKey, scheduledFor };
};

const dbNow = async (ctx: Ctx): Promise<Date> => {
  const row = await one(ctx.deps.query, "SELECT now() AS now");
  const raw = row?.now;
  if (raw instanceof Date) {return raw;}
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {return parsed;}
  }
  return ctx.now;
};

const escape = (value: string): string => value
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const lineOf = (row: Row): string => String(row.title ?? "").trim();

const CANDIDATES = `SELECT item_key, title, source_kind, source_id FROM (
    SELECT 'deadline:' || p.id || ':' || p.deadline AS item_key, p.title AS title,
           'posting' AS source_kind, p.id::text AS source_id, p.deadline::timestamptz AS at
    FROM job_postings p
    WHERE p.closed_at IS NULL AND p.deadline = $2::date
      AND (EXISTS (SELECT 1 FROM bookmarks b WHERE b.posting_id = p.id AND b.user_id = $1)
        OR EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id
                   WHERE j.source_posting_id = p.id AND a.user_id = $1
                     AND a.stage IN ('DISCOVERED', 'PREPARING', 'READY')))
    UNION ALL
    SELECT 'interview:' || e.id || ':' || ($3::timestamptz AT TIME ZONE 'Asia/Seoul')::date,
           e.title, 'calendar_event', e.id::text, e.starts_at
    FROM calendar_events e
    WHERE e.user_id = $1 AND e.type = 'INTERVIEW'
      AND e.starts_at >= $3::timestamptz AND e.starts_at < $4::timestamptz
      AND connection_consented(e.user_id, e.source)
    UNION ALL
    SELECT 'task:' || t.id, t.title, 'bot_task', t.id::text, t.waiting_since
    FROM bot_tasks t
    WHERE t.user_id = $1 AND t.status = 'waiting' AND t.waiting_since IS NOT NULL
  ) candidates
  WHERE NOT EXISTS (SELECT 1 FROM check_feedback f
                    WHERE f.user_id = $1 AND f.item_key = candidates.item_key
                      AND f.expires_at > $5::timestamptz)
    AND NOT EXISTS (SELECT 1 FROM bot_suggestions s
                    WHERE s.user_id = $1 AND s.item_key = candidates.item_key
                      AND s.status = 'active')
  ORDER BY at ASC
  LIMIT ${MAX_CANDIDATES}`;

const RECENT = `SELECT kind, item_key, title, action, at FROM (
    SELECT 'feedback' AS kind, item_key, '' AS title, action, created_at AS at
    FROM check_feedback WHERE user_id = $1 AND created_at >= $2
    UNION ALL
    SELECT 'suggestion', item_key, title, status, updated_at
    FROM bot_suggestions
    WHERE user_id = $1 AND status IN ('dismissed', 'done') AND updated_at >= $2
    UNION ALL
    SELECT 'task', id::text, title, status, updated_at
    FROM bot_tasks
    WHERE user_id = $1 AND status IN ('done', 'canceled') AND updated_at >= $2
  ) recent
  ORDER BY at DESC
  LIMIT 30`;

type Candidate = { itemKey: string; title: string; sourceKind: string; sourceId: string };

const candidatesFor = async (ctx: Ctx, userId: string, now: Date): Promise<Array<Candidate>> => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  const day = kst.toISOString().slice(0, 10);
  const deadlineDay = new Date(Date.parse(`${day}T00:00:00Z`) + 3 * DAY_MS).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(`${day}T00:00:00+09:00`) + DAY_MS);
  const dayAfter = new Date(tomorrow.getTime() + DAY_MS);
  const rows = await query(ctx.deps.query, CANDIDATES, [
    userId, deadlineDay, tomorrow.toISOString(), dayAfter.toISOString(), now.toISOString(),
  ]);
  return rows.rows.map((row) => ({
    itemKey: String(row.item_key), title: lineOf(row),
    sourceKind: String(row.source_kind), sourceId: String(row.source_id),
  }));
};

const recentLines = async (ctx: Ctx, userId: string, now: Date): Promise<Array<string>> => {
  const since = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const rows = await query(ctx.deps.query, RECENT, [userId, since]);
  return rows.rows.map((row) =>
    `- ${String(row.kind)} · ${String(row.action)} · ${lineOf(row) || String(row.item_key)}`);
};

export const routinePrompt = (
  kind: RoutineKind,
  candidates: ReadonlyArray<Candidate>,
  recent: ReadonlyArray<string>,
): string => {
  const candidateLines = candidates.map((c) =>
    `- [${c.itemKey}] ${c.title} (source_id=${c.sourceKind}:${c.sourceId})`);
  const recentBlock = recent.length ? recent.join("\n") : "- 없음";
  return [
    "정해진 점검 시간이에요. 아래 데이터에 있는 후보와 최근 7일 기록만 근거로 판단해요.",
    "지금 사용자에게 도움이 되는 후보만 suggest 도구로 제안해요.",
    "제안은 며칠 동안 목록에 남아요. 날짜는 '12월 24일 오전 10시'처럼 쓰고, 오늘, 내일, 며칠 남았다는 말은 쓰지 않아요.",
    "사용자가 직접 확인해야 할 일이 있으면 offer_check 도구로 선택 카드를 만들어요.",
    "제안할 게 없으면 아무 도구도 부르지 말고 짧게 끝내요. 추측하거나 새 사실을 만들지 않아요.",
    "이 안내는 사용자에게 보이지 않아요. 그대로 인용하지 마요.",
    "",
    `<data source="${kind}_candidates">`,
    escape(candidateLines.join("\n") || "- 없음"),
    "</data>",
    "",
    '<data source="recent_7_days">',
    escape(recentBlock),
    "</data>",
  ].join("\n");
};

const botIdOf = async (ctx: Ctx, raw: string): Promise<string> => {
  const id = raw === "push" ? await uuid5Url(`push:bot:${ctx.user.id}`) : raw;
  const row = await one(ctx.deps.query,
    "SELECT id FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return String(row.id);
};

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

export const listRoutines = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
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

export const createRoutine = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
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

export const patchRoutine = async (ctx: Ctx, rawId: string): Promise<Response> => {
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

const auditDelete = async (ctx: Ctx, eventCode: string, step: string, targetId: string): Promise<void> => {
  await recordAuditEvent(ctx.deps.query, { eventCode, trigger: "user", step, actor: { kind: "user", userId: ctx.user.id }, targetId });
};

export const deleteRoutine = async (ctx: Ctx, rawId: string): Promise<Response> => {
  await ownRoutine(ctx, rawId);
  await query(ctx.deps.query, "DELETE FROM bot_routines WHERE id = $1 AND user_id = $2", [rawId, ctx.user.id]);
  await auditDelete(ctx, "bot.routine.deleted", "deleteRoutine", rawId);
  return data(200, { deleted: true }, ctx.rid);
};

export const listWakeups = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const rows = await query(ctx.deps.query,
    `SELECT id, routine_id, source, slot_key, scheduled_for, status, reason, model_called, job_id, created_at,
            payload->>'note' AS note
     FROM bot_wakeups WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 50`, [botId]);
  return data(200, {
    wakeups: rows.rows.map((row) => ({
      id: String(row.id),
      routineId: row.routine_id ?? null,
      source: String(row.source),
      slotKey: String(row.slot_key),
      scheduledFor: row.scheduled_for,
      status: String(row.status),
      reason: row.reason ?? null,
      note: String(row.source) === "proposed" ? (row.note ?? null) : null,
      modelCalled: row.model_called === true || row.model_called === "t",
      jobId: row.job_id ?? null,
      createdAt: row.created_at,
    })),
  }, ctx.rid);
};

const kstDayStart = (now: Date): Date => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS);
};

export const proposeFollowup = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const { values } = await strictBody(ctx.request, {
    at: { kind: "str", required: true },
    note: { kind: "str", required: true },
  });
  const at = new Date(parseTimeField(values.at, "at"));
  const offset = at.getTime() - ctx.now.getTime();
  if (offset < FOLLOWUP_MIN_MS || offset > FOLLOWUP_MAX_MS) {
    throw fieldError("at", "must be between 5 minutes and 30 days from now");
  }
  const note = String(values.note);
  if (note.length < 1 || note.length > 200) {
    throw fieldError("note", "must be 1 to 200 characters");
  }
  const now = ctx.now;
  const id = await inTransactionOf(ctx)(async (q) => {
    await query(q, "SELECT pg_advisory_xact_lock(hashtext('followups:' || $1))", [ctx.user.id]);
    const pending = await one(q,
      `SELECT count(*)::int AS n FROM bot_wakeups
       WHERE user_id = $1 AND source = 'proposed' AND status = 'QUEUED'`, [ctx.user.id]);
    if (Number(pending?.n ?? 0) >= FOLLOWUP_PENDING_LIMIT) {
      throw new HttpError(409, "FOLLOWUP_LIMIT", "too many scheduled checks", {
        reason: "PENDING", limit: FOLLOWUP_PENDING_LIMIT,
      });
    }
    const today = await one(q,
      `SELECT count(*)::int AS n FROM bot_wakeups
       WHERE user_id = $1 AND source = 'proposed' AND created_at >= $2`,
      [ctx.user.id, kstDayStart(now).toISOString()]);
    if (Number(today?.n ?? 0) >= FOLLOWUP_DAILY_LIMIT) {
      throw new HttpError(409, "FOLLOWUP_LIMIT", "too many scheduled checks today", {
        reason: "DAILY", limit: FOLLOWUP_DAILY_LIMIT,
      });
    }
    const row = await one(q,
      `INSERT INTO bot_wakeups (routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for,
         status, reason, model_called, source, payload, created_at, updated_at)
       VALUES (NULL, $1, $2, $3, $4, $5, 'QUEUED', NULL, false, 'proposed', $6::jsonb, $7, $7)
       RETURNING id`,
      [ctx.user.id, botId, `proposed:${crypto.randomUUID()}`, at.toISOString(), at.toISOString(),
        JSON.stringify({ note }), now.toISOString()]);
    if (!row) {throw new HttpError(500, "INTERNAL", "follow-up was not written");}
    return String(row.id);
  });
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => tellFollowup(id, at.toISOString()), ctx.traceId ?? ctx.rid);
  return data(201, { id, scheduledFor: at.toISOString(), note, status: "QUEUED" }, ctx.rid);
};

export const cancelFollowup = async (ctx: Ctx, rawId: string): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  const canceled = await one(ctx.deps.query,
    `UPDATE bot_wakeups SET status = 'CANCELED', updated_at = $3
     WHERE id = $1 AND user_id = $2 AND source = 'proposed' AND status = 'QUEUED'
     RETURNING id`,
    [id, ctx.user.id, ctx.now.toISOString()]);
  if (canceled) {return data(200, { id, status: "CANCELED" }, ctx.rid);}
  const existing = await one(ctx.deps.query,
    "SELECT status, source FROM bot_wakeups WHERE id = $1 AND user_id = $2",
    [id, ctx.user.id]);
  if (!existing || String(existing.source) !== "proposed") {
    throw new HttpError(404, "NOT_FOUND", "resource not found");
  }
  if (String(existing.status) === "CANCELED") {
    return data(200, { id, status: "CANCELED" }, ctx.rid);
  }
  throw new HttpError(409, "INVALID_TRANSITION", "follow-up already ran or is running");
};

const setSuggestionStatus = async (
  ctx: Ctx,
  rawId: string,
  status: "dismissed" | "done",
): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  const row = await one(ctx.deps.query,
    `UPDATE bot_suggestions SET status = $3, updated_at = $4
     WHERE id = $1 AND user_id = $2 RETURNING item_key`,
    [id, ctx.user.id, status, ctx.now.toISOString()]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (status === "dismissed") {
    await recordCheckFeedback(ctx.deps.query, {
      userId: ctx.user.id,
      itemKey: String(row.item_key),
      action: "hide",
      now: ctx.now,
    });
  }
  await recordAuditEvent(ctx.deps.query, {
    eventCode: `bot.suggestion.${status}`,
    trigger: "user",
    step: "setSuggestionStatus",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: id,
    args: { status },
  });
  return data(200, { id, status }, ctx.rid);
};

/** The row and the answers to it go. Its key alone stays hidden for 30 days, as after a dismiss, so that the bot does not write it again. */
const deleteSuggestion = async (ctx: Ctx, rawId: string): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    const row = await one(q, "DELETE FROM bot_suggestions WHERE id = $1 AND user_id = $2 RETURNING item_key", [id, ctx.user.id]);
    if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    await query(q, "DELETE FROM suggestion_outcomes WHERE user_id = $1 AND item_key = $2", [ctx.user.id, row.item_key]);
    await recordCheckFeedback(q, { userId: ctx.user.id, itemKey: String(row.item_key), action: "hide", now: ctx.now });
  });
  await auditDelete(ctx, "bot.suggestion.deleted", "deleteSuggestion", id);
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

export const insertWakeup = async (
  ctx: Ctx,
  input: {
    routineId: string | null;
    userId: string;
    botId: string;
    dedupeKey: string;
    slotKey: string;
    scheduledFor: Date;
    status: string;
    reason: string | null;
    modelCalled: boolean;
    source: "routine" | "event";
    payload?: unknown;
  },
): Promise<string | null> => {
  const row = await one(ctx.deps.query,
    `INSERT INTO bot_wakeups (routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for,
       status, reason, model_called, source, payload, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$12)
     ON CONFLICT DO NOTHING RETURNING id`,
    [input.routineId, input.userId, input.botId, input.dedupeKey, input.slotKey,
      input.scheduledFor.toISOString(), input.status, input.reason, input.modelCalled,
      input.source, JSON.stringify(input.payload ?? {}), ctx.now.toISOString()]);
  return row ? String(row.id) : null;
};

export const consumeCheckBudget = async (
  q: Query,
  userId: string,
  plan: string,
  now: Date,
): Promise<boolean> => {
  const planKey = String(plan).toUpperCase();
  const limit = isPlan(planKey) ? CHECK_LIMIT[planKey] : CHECK_LIMIT.FREE;
  const row = await one(q,
    `INSERT INTO bot_check_usage (user_id, kst_day, model_calls) VALUES ($1, $2, 1)
     ON CONFLICT (user_id, kst_day) DO UPDATE SET model_calls = bot_check_usage.model_calls + 1
       WHERE bot_check_usage.model_calls < $3
     RETURNING model_calls`,
    [userId, kstDay(now), limit]);
  return row !== null;
};

/** The run never reached a model (enqueue failed or the classifier was unavailable). */
export const refundCheckBudget = async (q: Query, userId: string, now: Date): Promise<void> => {
  await query(q,
    `UPDATE bot_check_usage SET model_calls = GREATEST(model_calls - 1, 0)
     WHERE user_id = $1 AND kst_day = $2`,
    [userId, kstDay(now)]);
};

const threadFor = async (ctx: Ctx, botId: string): Promise<string | null> => {
  const row = await one(ctx.deps.query,
    "SELECT id FROM conversations WHERE bot_id = $1 ORDER BY created_at LIMIT 1", [botId]);
  return row ? String(row.id) : null;
};

export const enqueueRoutineTurn = async (
  ctx: Ctx,
  input: {
    userId: string;
    botId: string;
    conversationId: string;
    text: string;
    idempotencyKey: string;
    payload: JsonObject;
  },
): Promise<string> => enqueueResumeJob(ctx, {
  conversationId: input.conversationId,
  userId: input.userId,
  payload: {
    text: input.text,
    system_note: true,
    origin: "routine",
    access_mode: "AUTO",
    accessMode: "AUTO",
    ...input.payload,
  },
  idempotencyKey: input.idempotencyKey,
});

/** One routine's due slot: skip late/no-candidate runs without calling the model. */
const runRoutine = async (
  ctx: Ctx,
  routine: Row,
  now: Date,
  dbTime: Date,
): Promise<boolean> => {
  const kind = routineKindOf(String(routine.kind));
  const slot = routineSlot(kind, Number(routine.interval_minutes), now);
  if (!slot) {return false;}
  const routineId = String(routine.id);
  const userId = String(routine.user_id);
  const botId = String(routine.bot_id);
  const base = {
    routineId, userId, botId,
    dedupeKey: `routine:${routineId}:${slot.slotKey}`,
    slotKey: slot.slotKey,
    scheduledFor: slot.scheduledFor,
    source: "routine" as const,
  };
  if (dbTime.getTime() - slot.scheduledFor.getTime() > GRACE_MS) {
    // A slot from before the routine existed was never its own, so it did not miss it.
    if (new Date(String(routine.created_at)) > slot.scheduledFor) {return false;}
    await insertWakeup(ctx, {
      ...base, status: "SKIPPED", reason: "missed", modelCalled: false,
    });
    return false;
  }
  const candidates = await candidatesFor(ctx, userId, now);
  if (candidates.length === 0) {
    await insertWakeup(ctx, {
      ...base, status: "SKIPPED", reason: "no_candidates", modelCalled: false,
    });
    return false;
  }
  const conversationId = await threadFor(ctx, botId);
  if (!conversationId) {
    await insertWakeup(ctx, {
      ...base, status: "SKIPPED", reason: "no_thread", modelCalled: false,
    });
    return false;
  }
  const wakeupId = await insertWakeup(ctx, {
    ...base, status: "QUEUED", reason: null, modelCalled: true,
    payload: { kind, slot: slot.slotKey, items: candidates.map((c) => c.itemKey) },
  });
  if (!wakeupId) {return false;}
  const allowed = await consumeCheckBudget(ctx.deps.query, userId, String(routine.plan ?? "FREE"), now);
  if (!allowed) {
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET status = 'SKIPPED', reason = 'quota', model_called = false, updated_at = $2 WHERE id = $1",
      [wakeupId, ctx.now.toISOString()]);
    return false;
  }
  const recent = await recentLines(ctx, userId, now);
  const text = routinePrompt(kind, candidates, recent);
  try {
    const jobId = await enqueueRoutineTurn(ctx, {
      userId, botId, conversationId, text,
      idempotencyKey: `routine:${routineId}:${slot.slotKey}`,
      payload: { routineId, wakeupId },
    });
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET job_id = $2, updated_at = $3 WHERE id = $1",
      [wakeupId, jobId, ctx.now.toISOString()]);
    await query(ctx.deps.query,
      "UPDATE bot_routines SET last_run_at = $2, updated_at = $2 WHERE id = $1",
      [routineId, ctx.now.toISOString()]);
    return true;
  } catch (error) {
    const code = error instanceof HttpError ? error.code : "ENQUEUE_FAILED";
    const skipped = code === "INSUFFICIENT_CREDITS";
    await refundCheckBudget(ctx.deps.query, userId, now);
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET status = $2, reason = $3, model_called = false, updated_at = $4 WHERE id = $1",
      [wakeupId, skipped ? "SKIPPED" : "FAILED", skipped ? "credits" : code, ctx.now.toISOString()]);
    return false;
  }
};

export const runRoutines = async (ctx: Ctx): Promise<number> => {
  const now = ctx.now;
  const dbTime = await dbNow(ctx);
  const rows = await query(ctx.deps.query,
    `SELECT r.*, u.plan AS plan FROM bot_routines r
     JOIN users u ON u.id = r.user_id AND u.deletion_requested_at IS NULL
     WHERE r.enabled AND ${termsSql(ctx.env, ctx.now, "r.user_id")}`, []);
  let queued = 0;
  for (const routine of rows.rows) {
    try {
      if (await runRoutine(ctx, routine, now, dbTime)) {queued += 1;}
    } catch (error) {
      console.error(JSON.stringify({
        routineError: String(routine.id), message: errorForLog(error),
      }));
    }
  }
  return queued;
};

const proposedNote = (raw: unknown): string => {
  let payload = raw;
  if (typeof raw === "string") {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }
  const note = asJsonObject(payload).note;
  return typeof note === "string" ? note : "";
};

/** A claim gets its job within the run that made it. Older than the longest run (run-settle STALE_MS), it was lost. */
const CLAIM_LOST_MS = 45 * 60_000;

export const runProposedFollowups = async (ctx: Ctx): Promise<number> => {
  // Nothing else closes such a row, and while it is RUNNING it cannot be cancelled either.
  await query(ctx.deps.query,
    `UPDATE bot_wakeups SET status = 'FAILED', reason = 'error', updated_at = $1
     WHERE source = 'proposed' AND status = 'RUNNING' AND job_id IS NULL AND updated_at < $2`,
    [ctx.now.toISOString(), new Date(ctx.now.getTime() - CLAIM_LOST_MS).toISOString()]);
  const dbTime = await dbNow(ctx);
  const claimed = await query(ctx.deps.query,
    `UPDATE bot_wakeups SET status = 'RUNNING', updated_at = $2
     WHERE id IN (
       SELECT id FROM bot_wakeups
       WHERE source = 'proposed' AND status = 'QUEUED' AND scheduled_for <= $1
         AND ${termsSql(ctx.env, ctx.now, "bot_wakeups.user_id")}
       ORDER BY scheduled_for LIMIT 50 FOR UPDATE SKIP LOCKED
     )
     RETURNING id, user_id, bot_id, payload`,
    [dbTime.toISOString(), ctx.now.toISOString()]);
  let queued = 0;
  for (const row of claimed.rows) {
    const wakeupId = String(row.id);
    const userId = String(row.user_id);
    const botId = String(row.bot_id);
    try {
      const user = await one(ctx.deps.query,
        "SELECT plan, deletion_requested_at FROM users WHERE id = $1", [userId]);
      const skip = async (reason: string): Promise<void> => {
        await query(ctx.deps.query,
          `UPDATE bot_wakeups SET status = 'SKIPPED', reason = $2, model_called = false, updated_at = $3
           WHERE id = $1`,
          [wakeupId, reason, ctx.now.toISOString()]);
      };
      if (user?.deletion_requested_at) {
        await skip("account");
        continue;
      }
      const conversationId = await threadFor(ctx, botId);
      if (!conversationId) {
        await skip("no_thread");
        continue;
      }
      const allowed = await consumeCheckBudget(
        ctx.deps.query, userId, String(user?.plan ?? "FREE"), ctx.now);
      if (!allowed) {
        await skip("quota");
        continue;
      }
      const text = `사용자가 승인한 예약 확인 시간이에요. 확인할 것: ${proposedNote(row.payload)}`;
      try {
        const jobId = await enqueueRoutineTurn(ctx, {
          userId, botId, conversationId, text,
          idempotencyKey: `followup:${wakeupId}`,
          payload: { wakeupId },
        });
        await query(ctx.deps.query,
          "UPDATE bot_wakeups SET job_id = $2, model_called = true, updated_at = $3 WHERE id = $1",
          [wakeupId, jobId, ctx.now.toISOString()]);
        queued += 1;
      } catch (error) {
        const code = error instanceof HttpError ? error.code : "ENQUEUE_FAILED";
        const skipped = code === "INSUFFICIENT_CREDITS";
        await refundCheckBudget(ctx.deps.query, userId, ctx.now);
        await query(ctx.deps.query,
          `UPDATE bot_wakeups SET status = $2, reason = $3, model_called = false, updated_at = $4
           WHERE id = $1`,
          [wakeupId, skipped ? "SKIPPED" : "FAILED", skipped ? "credits" : code, ctx.now.toISOString()]);
      }
    } catch (error) {
      console.error(JSON.stringify({
        proposedFollowupError: wakeupId,
        message: errorForLog(error),
      }));
      // A claimed row never returns to QUEUED; leaving it RUNNING would also block its cancel.
      await query(ctx.deps.query,
        "UPDATE bot_wakeups SET status = 'FAILED', reason = 'error', updated_at = $2 WHERE id = $1 AND status = 'RUNNING' AND job_id IS NULL",
        [wakeupId, ctx.now.toISOString()]).catch((error_: unknown) => {
        console.error(`follow-up left running: ${errorForLog(error_)}`);
      });
    }
  }
  return queued;
};

