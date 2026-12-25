import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import type { Ctx } from "../types.ts";
import { enqueueResumeJob } from "../ai-jobs.ts";
import type { JsonObject } from "../json.ts";
import { isPlan, CHECK_LIMIT, kstDay } from "./routine-shared.ts";

export const dbNow = async (ctx: Ctx): Promise<Date> => {
  const row = await one(ctx.deps.query, "SELECT now() AS now");
  const raw = row?.now;
  if (raw instanceof Date) {return raw;}
  if (typeof raw === "string") {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {return parsed;}
  }
  return ctx.now;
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

export const threadFor = async (ctx: Ctx, botId: string): Promise<string | null> => {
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
