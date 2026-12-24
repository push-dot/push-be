import { timingSafeEqual } from "node:crypto";

import { recordAuditEvent } from "../audit.ts";
import { one, query } from "../db.ts";
import { HttpError, data, randomToken, sha256Hex } from "../http.ts";
import { asJsonObject } from "../json.ts";
import { termsApply, termsApplyTo } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { googleAccessToken } from "./integrations.ts";

export const CALENDAR_WEBHOOK = "/api/v1/integrations/google/calendar/webhook";
export const CALENDAR_WATCH = "/api/v1/integrations/google/calendar/watch";

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");

const hashMatches = async (presented: string, expectedHash: string): Promise<boolean> => {
  const actual = await sha256Hex(presented);
  const left = Buffer.from(actual);
  const right = Buffer.from(expectedHash);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * N-70: register a Google push channel. This is an external write, so the AI tool is
 * ALWAYS_ASK and core requires its approved card on the act-as path.
 */
export const registerCalendarWatch = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.GOOGLE_CALENDAR_ENABLED !== "true" || !termsApply(ctx)) {throw featureOff();}
  const address = (ctx.env.GOOGLE_CALENDAR_WEBHOOK_URL || "").trim();
  if (!address) {throw new HttpError(503, "NOT_CONFIGURED", "calendar webhook URL is not configured");}
  const token = randomToken();
  const channelId = crypto.randomUUID();
  const accessToken = await googleAccessToken(ctx);
  const res = await (ctx.deps.fetch ?? fetch)(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events/watch",
    {
      method: "POST",
      headers: {
        authorization: "Bearer " + accessToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: channelId,
        type: "web_hook",
        address,
        token,
        params: { ttl: "604800" },
      }),
    },
  );
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "calendar watch registration failed");}
  const body = asJsonObject(await res.json().catch(() => ({})));
  const resourceId = typeof body.resourceId === "string" ? body.resourceId : "";
  const expiresMs = Number(body.expiration);
  const expiresAt = Number.isFinite(expiresMs) && expiresMs > 0
    ? new Date(expiresMs).toISOString() : null;
  await query(ctx.deps.query,
    `INSERT INTO google_calendar_channels (channel_id, user_id, resource_id, token_hash, expires_at, created_at)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (channel_id) DO UPDATE SET resource_id = EXCLUDED.resource_id,
       token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at`,
    [channelId, ctx.user.id, resourceId, await sha256Hex(token), expiresAt, ctx.now.toISOString()]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "calendar.watch.registered",
    trigger: "bot_turn",
    step: "registerCalendarWatch",
    actor: { kind: "bot_turn", userId: ctx.user.id },
    targetId: channelId,
    args: { channelId },
  });
  return data(200, { channelId, resourceId, expiresAt }, ctx.rid);
};

/**
 * Google posts here with the channel token. A verified change is recorded for P9 and marks the
 * integration stale so the next calendar read syncs through its syncToken.
 */
export const receiveCalendarWebhook = async (ctx: Ctx): Promise<Response> => {
  const channelId = ctx.request.headers.get("x-goog-channel-id") || "";
  const token = ctx.request.headers.get("x-goog-channel-token") || "";
  if (!channelId || !token) {throw new HttpError(401, "UNAUTHENTICATED", "unauthenticated");}
  const channel = await one(ctx.deps.query,
    "SELECT user_id, token_hash FROM google_calendar_channels WHERE channel_id = $1", [channelId]);
  if (!channel || !(await hashMatches(token, String(channel.token_hash)))) {
    throw new HttpError(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const userId = String(channel.user_id);
  // Answered as received, so Google does not send it again; nothing is recorded or marked stale.
  if (!await termsApplyTo(ctx, userId)) {return data(200, { received: true }, ctx.rid);}
  const state = ctx.request.headers.get("x-goog-resource-state") || "";
  const rawNumber = ctx.request.headers.get("x-goog-message-number") || "";
  const messageNumber = /^\d+$/.test(rawNumber) ? Number(rawNumber) : null;
  await query(ctx.deps.query,
    `INSERT INTO calendar_changes (id, user_id, channel_id, resource_state, message_number, received_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [crypto.randomUUID(), userId, channelId, state.slice(0, 100), messageNumber, ctx.now.toISOString()]);
  await query(ctx.deps.query,
    "UPDATE google_integrations SET last_synced_at = NULL, updated_at = $2 WHERE user_id = $1",
    [userId, ctx.now.toISOString()]);
  return data(200, { received: true }, ctx.rid);
};

export const isCalendarWebhook = (method: string, path: string): boolean =>
  method === "POST" && path === CALENDAR_WEBHOOK;

export const dispatchCalendarWebhook = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (isCalendarWebhook(ctx.request.method, path)) {return receiveCalendarWebhook(ctx);}
  if (path === CALENDAR_WATCH && ctx.request.method === "POST") {return registerCalendarWatch(ctx);}
  return null;
};