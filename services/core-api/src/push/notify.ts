import { query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import type { Ctx } from "../types.ts";
import { deliverPush } from "./notifier.ts";

export type Notice = {
  userId: string;
  type: string;
  title: string;
  body: string;
  target: JsonObject;
  conversationId?: string;
  pushBody?: string;
};

interface NotifyPayload {
  notificationId: string;
  userId: string;
  kind: string;
  title: string;
  body: string;
  target: Notice["target"];
  createdAt: string;
  pushBody?: string;
  conversationId?: string;
}

export const queued = (ctx: Ctx): boolean => (ctx.env.QUEUE_BACKEND || "").trim().toLowerCase() === "redis";

export const sendNotification = async (ctx: Ctx, notice: Notice): Promise<string> => {
  const id = crypto.randomUUID();
  const payload: NotifyPayload = {
    notificationId: id,
    userId: notice.userId,
    kind: notice.type,
    title: notice.title,
    body: notice.body,
    target: notice.target,
    createdAt: ctx.now.toISOString(),
  };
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
    await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher("q:notify"));
    return id;
  }
  await query(ctx.deps.query,
    "INSERT INTO notifications (id, user_id, type, title, body, target, read_at, created_at, conversation_id) VALUES ($1,$2,$3,$4,$5,$6::jsonb,NULL,$7,$8)",
    [id, notice.userId, notice.type, notice.title, notice.body, JSON.stringify(notice.target), ctx.now.toISOString(), notice.conversationId ?? null]);
  await deliverPush(ctx, notice.userId, notice.title, notice.pushBody ?? notice.body, notice.target);
  return id;
};
