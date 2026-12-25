import { isBlockedBetween } from "../blocks.ts";
import { query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import type { Ctx } from "../types.ts";
import { appForTarget, deliverPush } from "./notifier.ts";

export type NotificationSource = "bot" | "push";

// Every AI_DONE notice is Bot-originated; the rest come from Push features.
export const sourceOf = (notice: Pick<Notice, "type" | "source">): NotificationSource =>
  notice.source ?? (notice.type === "AI_DONE" ? "bot" : "push");

export type Notice = {
  /** Reuse a row the caller already wrote (O-107 doc-done). */
  id?: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  target: JsonObject;
  conversationId?: string;
  pushBody?: string;
  source?: NotificationSource;
  /** Push only this app's devices (user_devices.app). Unset: every device the source allows. */
  app?: string;
  /** The person whose act this notice reports. A block between the two stops it. */
  actorId?: string;
};

interface NotifyPayload {
  actorId?: string;
  notificationId: string;
  userId: string;
  kind: string;
  title: string;
  body: string;
  target: Notice["target"];
  createdAt: string;
  source: NotificationSource;
  app?: string;
  pushBody?: string;
  conversationId?: string;
}

export const queued = (ctx: Ctx): boolean => (ctx.env.QUEUE_BACKEND || "").trim().toLowerCase() === "redis";

export const sendNotification = async (ctx: Ctx, notice: Notice): Promise<string> => {
  const id = notice.id ?? crypto.randomUUID();
  if (notice.actorId && await isBlockedBetween(ctx.deps.query, notice.userId, notice.actorId)) {return id;}
  const payload: NotifyPayload = {
    notificationId: id,
    userId: notice.userId,
    kind: notice.type,
    title: notice.title,
    body: notice.body,
    target: notice.target,
    createdAt: ctx.now.toISOString(),
    source: sourceOf(notice),
  };
  const app = notice.app ?? appForTarget(notice.target);
  if (app) {payload.app = app;}
  if (notice.actorId) {payload.actorId = notice.actorId;}
  if (notice.pushBody !== null && notice.pushBody !== undefined) {payload.pushBody = notice.pushBody;}
  if (notice.conversationId !== null && notice.conversationId !== undefined) {payload.conversationId = notice.conversationId;}
  if (queued(ctx)) {
    await enqueueJob(ctx.deps.query, {
      now: ctx.now,
      type: "notify",
      userId: notice.userId,
      plan: "FREE",
      payload,
      conversationId: notice.conversationId,
    });
    await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher("q:notify"), ctx.traceId ?? ctx.rid);
    return id;
  }
  await query(ctx.deps.query,
    "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, conversation_id, source) VALUES ($1,$2,$3,$4,$5,$6::jsonb,NULL,$7,$8,$9) ON CONFLICT (id) DO NOTHING",
    [id, notice.userId, notice.type, notice.title, notice.body, JSON.stringify(notice.target), ctx.now.toISOString(), notice.conversationId ?? null, payload.source]);
  await deliverPush(ctx, notice.userId, notice.title, notice.pushBody ?? notice.body, notice.target, payload.source, app);
  return id;
};
