import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError } from "../http.ts";
import { termsSql } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { asJsonObject } from "../json.ts";
import { errorForLog } from "../error-log.ts";
import { SEOUL, zoneSql } from "../zone.ts";
import { routineKindOf, routineSlot } from "./routine-shared.ts";
import { insertWakeup, threadFor, consumeCheckBudget, enqueueRoutineTurn, refundCheckBudget, dbNow } from "./routine-turns.ts";
import { candidatesFor, recentLines, routinePrompt } from "./routine-prompt.ts";

const GRACE_MS = 10 * 60 * 1000;

/** One routine's due slot: skip late/no-candidate runs without calling the model. */
const runRoutine = async (
  ctx: Ctx,
  routine: Row,
  now: Date,
  dbTime: Date,
): Promise<boolean> => {
  const kind = routineKindOf(String(routine.kind));
  const zone = String(routine.zone ?? SEOUL);
  const slot = routineSlot(kind, Number(routine.interval_minutes), now, zone);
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
  const candidates = await candidatesFor(ctx, userId, now, zone);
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
    `SELECT r.*, u.plan AS plan, ${zoneSql("u")} AS zone FROM bot_routines r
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
