import { isBlockedBetween } from "../blocks.ts";
import { one, query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import { langOf, said } from "../reply-lang.ts";
import type { Lang, Text } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";
import { appForTarget, deliverPush } from "./notifier.ts";

type NotificationSource = "bot" | "push";

// Every AI_DONE notice is Bot-originated; the rest come from Push features.
const sourceOf = (notice: Pick<Notice, "type" | "source">): NotificationSource =>
  notice.source ?? (notice.type === "AI_DONE" ? "bot" : "push");

export type Notice = {
  /** Reuse a row the caller already wrote (O-107 doc-done). */
  id?: string;
  userId: string;
  type: string;
  title: Text;
  body: Text;
  target: JsonObject;
  conversationId?: string;
  pushBody?: Text;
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

const isObjectText = (value: Text | null | undefined): value is { ko: string; en: string } =>
  typeof value === "object" && value !== null;

const receiverLang = async (ctx: Ctx, userId: string): Promise<Lang> => {
  const row = await one(ctx.deps.query, "SELECT locale FROM users WHERE id = $1", [userId]);
  const locale = row?.locale;
  return langOf(null, locale === null || locale === undefined ? null : String(locale));
};

export const sendNotification = async (ctx: Ctx, notice: Notice): Promise<string> => {
  const id = notice.id ?? crypto.randomUUID();
  if (notice.actorId && await isBlockedBetween(ctx.deps.query, notice.userId, notice.actorId)) {return id;}
  const lang = isObjectText(notice.title) || isObjectText(notice.body) || isObjectText(notice.pushBody)
    ? await receiverLang(ctx, notice.userId)
    : "ko";
  const title = said(notice.title, lang);
  const body = said(notice.body, lang);
  const pushBody = notice.pushBody === null || notice.pushBody === undefined ? undefined : said(notice.pushBody, lang);
  const payload: NotifyPayload = {
    notificationId: id,
    userId: notice.userId,
    kind: notice.type,
    title,
    body,
    target: notice.target,
    createdAt: ctx.now.toISOString(),
    source: sourceOf(notice),
  };
  const app = notice.app ?? appForTarget(notice.target);
  if (app) {payload.app = app;}
  if (notice.actorId) {payload.actorId = notice.actorId;}
  if (pushBody !== undefined) {payload.pushBody = pushBody;}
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
    [id, notice.userId, notice.type, title, body, JSON.stringify(notice.target), ctx.now.toISOString(), notice.conversationId ?? null, payload.source]);
  await deliverPush(ctx, notice.userId, title, pushBody ?? body, notice.target, payload.source, app);
  return id;
};
