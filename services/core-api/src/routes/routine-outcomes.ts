import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { asJsonObject, isJsonObject } from "../json.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { sendNotification } from "../push/notify.ts";
import type { Notice } from "../push/notify.ts";

const EXCLUDED_FAILURES = new Set([
  "INSUFFICIENT_CREDITS", "INTEGRATION_REQUIRED", "FEATURE_DISABLED", "NOT_CONFIGURED", "NEEDS_REAUTH",
]);

const escapeHtml = (value: string): string => value
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A mail of its own. With one, a database that cannot take the row does not stop the mail. */
type AlertMail = { subject: string; key: string; keyIfUnwritten: string };

export const recordOpsAlert = async (
  ctx: Pick<Ctx, "env" | "deps" | "now">,
  kind: string,
  detail: string,
  userId: string | null = null,
  mail?: AlertMail,
): Promise<void> => {
  let written = true;
  try {
    await query(ctx.deps.query,
      "INSERT INTO ops_alerts (kind, detail, user_id, created_at) VALUES ($1,$2,$3,$4)",
      [kind, detail.slice(0, 1000), userId, ctx.now.toISOString()]);
  } catch (error) {
    if (!mail) {throw error;}
    written = false;
    console.error(`ops alert ${kind} not written: ${errorForLog(error)}`);
  }
  const to = (ctx.env.ALERT_EMAIL_TO || "").trim();
  if (!to) {return;}
  // Both environments share one mail account: the subject says which server, and staging's keys are its own.
  const staging = (ctx.env.SENTRY_ENVIRONMENT ?? "").trim() === "staging";
  const key = (written ? mail?.key : mail?.keyIfUnwritten) ?? `ops:${kind}:${ctx.now.toISOString().slice(0, 13)}`;
  try {
    const { createMailer } = await import("../mail/mailer.ts");
    await createMailer(ctx.env, ctx.deps).send({
      to,
      subject: `[${staging ? "push-be staging" : "push-be"}] ${mail?.subject ?? kind}`,
      text: detail.slice(0, 2000),
      html: `<pre>${escapeHtml(detail.slice(0, 2000))}</pre>`,
      idempotencyKey: staging ? `staging:${key}` : key,
    });
  } catch {
    console.error(JSON.stringify({ opsAlertMailFailed: kind }));
  }
};

const parseJsonObject = (value: unknown): JsonObject => {
  if (typeof value === "string") {
    try {
      return asJsonObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return asJsonObject(value);
};

const causeOf = (error: JsonObject): string => {
  const details = error.details;
  return isJsonObject(details) && typeof details.cause === "string" ? details.cause : "";
};

const failureCode = (error: JsonObject): string => {
  const code = typeof error.code === "string" ? error.code : "";
  return code || causeOf(error);
};

const isProviderFailure = (error: JsonObject): boolean => {
  const cause = causeOf(error);
  const code = typeof error.code === "string" ? error.code : "";
  return cause === "upstream" || cause === "rate_limit"
    || code === "RATE_LIMITED" || code === "UPSTREAM";
};

const notifyRoutineFailure = async (
  ctx: Ctx,
  routine: Row,
  userId: string,
  botId: string,
  disabled: boolean,
  wakeupId: string | null,
): Promise<void> => {
  const key = disabled
    ? `routine-disabled:${String(routine.id)}`
    : `routine-failed:${String(routine.id)}:${wakeupId ?? ctx.now.toISOString().slice(0, 10)}`;
  try {
    const claimed = await one(ctx.deps.query,
      `INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ($1, $2)
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key`,
      [key, ctx.now.toISOString()]);
    if (!claimed) {return;}
    const notice: Notice = {
      userId,
      type: "AI_DONE",
      title: disabled
        ? { ko: "루틴을 멈췄어요", en: "Routine paused" }
        : { ko: "점검을 마치지 못했어요", en: "Couldn't finish the check" },
      body: disabled
        ? { ko: "연속으로 실패해서 잠시 멈췄어요. 설정에서 다시 켤 수 있어요.", en: "It failed several times in a row, so it's paused. You can turn it back on in Settings." }
        : { ko: "다음에 다시 시도할게요.", en: "I'll try again next time." },
      target: { kind: "bot", id: botId },
      source: "bot",
    };
    if (!disabled) {notice.pushBody = { ko: "다음에 다시 시도할게요.", en: "I'll try again next time." };}
    await sendNotification(ctx, notice);
  } catch (error) {
    console.error(JSON.stringify({
      routineNotifyError: errorForLog(error),
    }));
  }
};

/**
 * F-27/O-148/O-149: called by the ai-done route when a routine/event turn ends.
 * Returns true when the generic AI-done notification must be suppressed.
 * A check that suggested nothing is silent.
 */
export const routineJobOutcome = async (
  ctx: Ctx,
  jobId: string,
  outcome: "done" | "failed",
): Promise<boolean> => {
  const job = await one(ctx.deps.query,
    "SELECT payload, error FROM ai_jobs WHERE id = $1", [jobId]);
  if (!job) {return false;}
  const payload = parseJsonObject(job.payload);
  const routineId = typeof payload.routineId === "string" ? payload.routineId : null;
  const wakeupId = typeof payload.wakeupId === "string" ? payload.wakeupId : null;
  const eventTrigger = payload.eventTrigger !== undefined && payload.eventTrigger !== null;
  if (!routineId && !eventTrigger && !wakeupId) {
    // Same rule as the worker: nobody asked for this run, so nobody is told that it failed.
    return outcome === "failed" && (payload.origin ?? "user_turn") !== "user_turn" && !payload.resume;
  }
  const wakeup = wakeupId
    ? await one(ctx.deps.query, "SELECT * FROM bot_wakeups WHERE id = $1", [wakeupId])
    : null;
  const routine = routineId
    ? await one(ctx.deps.query, "SELECT * FROM bot_routines WHERE id = $1", [routineId])
    : null;
  const userId = String(routine?.user_id ?? wakeup?.user_id ?? ctx.user.id);
  const botId = String(routine?.bot_id ?? wakeup?.bot_id ?? "");
  if (outcome === "done") {
    if (wakeupId) {
      await query(ctx.deps.query,
        "UPDATE bot_wakeups SET status = 'DONE', updated_at = $2 WHERE id = $1",
        [wakeupId, ctx.now.toISOString()]);
    }
    if (routineId) {
      await query(ctx.deps.query,
        "UPDATE bot_routines SET consecutive_failures = 0, last_run_at = $2, updated_at = $2 WHERE id = $1",
        [routineId, ctx.now.toISOString()]);
    }
    if (payload.resume) {return false;}
    const card = await one(ctx.deps.query,
      "SELECT 1 FROM chat_events WHERE job_id = $1 AND type IN ('result', 'choice') LIMIT 1",
      [jobId]);
    return !card;
  }
  const error = parseJsonObject(job.error);
  const code = failureCode(error);
  const cause = causeOf(error);
  const excluded = EXCLUDED_FAILURES.has(code) || cause === "credit" || cause === "auth";
  const provider = isProviderFailure(error);
  if (wakeupId) {
    await query(ctx.deps.query,
      "UPDATE bot_wakeups SET status = $2, reason = $3, updated_at = $4 WHERE id = $1",
      [wakeupId, excluded ? "SKIPPED" : "FAILED", code || "failed", ctx.now.toISOString()]);
  }
  if (provider && !excluded) {
    await recordOpsAlert(ctx, "routine.provider_failure", `${code || "provider"} job=${jobId}`, userId);
  }
  if (!routineId || !routine || excluded) {return true;}
  const updated = await one(ctx.deps.query,
    `UPDATE bot_routines SET consecutive_failures = consecutive_failures + 1, updated_at = $2
     WHERE id = $1 RETURNING consecutive_failures`,
    [routineId, ctx.now.toISOString()]);
  const failures = Number(updated?.consecutive_failures ?? 0);
  if (failures >= 5) {
    await query(ctx.deps.query,
      "UPDATE bot_routines SET enabled = false, disabled_reason = 'consecutive_failures', updated_at = $2 WHERE id = $1",
      [routineId, ctx.now.toISOString()]);
    if (!provider) {await notifyRoutineFailure(ctx, routine, userId, botId, true, wakeupId);}
  } else if (failures === 1 && !provider) {
    await notifyRoutineFailure(ctx, routine, userId, botId, false, wakeupId);
  }
  return true;
};
