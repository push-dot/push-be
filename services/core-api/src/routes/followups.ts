import { parseTimeField, strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Transaction } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { tellFollowup, withDispatcher } from "../jobs/enqueue.ts";
import type { Ctx } from "../types.ts";
import { DAY_MS, botIdOf, KST_OFFSET_MS } from "./routine-shared.ts";

const FOLLOWUP_PENDING_LIMIT = 5;
const FOLLOWUP_DAILY_LIMIT = 10;
const FOLLOWUP_MIN_MS = 5 * 60 * 1000;
const FOLLOWUP_MAX_MS = 30 * DAY_MS;

const inTransactionOf = (ctx: Ctx): Transaction =>
  ctx.deps.transaction ?? ((work) => work(ctx.deps.query));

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
      [ctx.user.id, botId, `proposed:${ctx.rowId ?? crypto.randomUUID()}`, at.toISOString(), at.toISOString(),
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
