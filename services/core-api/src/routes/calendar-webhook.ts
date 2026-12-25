import { outside } from "../outside.ts";
import { timingSafeEqual } from "node:crypto";

import { recordAuditEvent } from "../audit.ts";
import { one, query } from "../db.ts";
import { HttpError, data, randomToken, sha256Hex } from "../http.ts";
import { asJsonObject } from "../json.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { errorForLog } from "../error-log.ts";
import { termsApply, termsApplyTo, termsSql } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { stopChannels } from "./google-calendar.ts";
import { googleAccessToken } from "./google-client.ts";
import { requireJob } from "./notification-jobs.ts";

const CALENDAR_WEBHOOK = "/api/v1/integrations/google/calendar/webhook";
const CALENDAR_WATCH = "/api/v1/integrations/google/calendar/watch";

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");

const watchOn = (ctx: Ctx): boolean =>
  ctx.env.GOOGLE_CALENDAR_ENABLED === "true" && ctx.env.GOOGLE_CALENDAR_WATCH_ENABLED === "true";

/** Google will not give this person a channel: asking again every hour changes nothing. */
const REFUSED = new Set([401, 403, 404, 410]);
class WatchRefused extends HttpError {}

/** Google answers 403 for a rate or quota limit too. That passes, so such an answer ends nothing. */
const LIMITS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded", "dailyLimitExceeded", "RESOURCE_EXHAUSTED"]);
const overLimit = async (res: Response): Promise<boolean> => {
  const error = asJsonObject(asJsonObject(await res.json().catch(() => ({}))).error);
  const items = [error.errors, error.details].flatMap((list) => (Array.isArray(list) ? list : []));
  return [error.status, ...items.map((item) => asJsonObject(item).reason)].some((reason) => LIMITS.has(String(reason)));
};

const hashMatches = async (presented: string, expectedHash: string): Promise<boolean> => {
  const actual = await sha256Hex(presented);
  const left = Buffer.from(actual);
  const right = Buffer.from(expectedHash);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Where Google posts to. Empty when there is no https address it could reach. */
const webhookAddress = (ctx: Ctx): string => {
  const override = (ctx.env.GOOGLE_CALENDAR_WEBHOOK_URL || "").trim();
  if (override) {return override;}
  const origin = callbackOrigin(ctx, "google");
  return origin.startsWith("https://") ? origin + CALENDAR_WEBHOOK : "";
};

/** A new channel first, then every older one of this person ends, so there is never a gap and never a second one. */
const openWatch = async (ctx: Ctx, address: string): Promise<{ channelId: string; resourceId: string; expiresAt: string | null }> => {
  const token = randomToken();
  const channelId = crypto.randomUUID();
  const accessToken = await googleAccessToken(ctx);
  const res = await outside(ctx.deps.fetch ?? fetch, "google")(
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
  if (!res.ok) {
    const refused = REFUSED.has(res.status) && !(res.status === 403 && await overLimit(res));
    const Failure = refused ? WatchRefused : HttpError;
    throw new Failure(502, "PROVIDER_ERROR", "calendar watch registration failed");
  }
  const body = asJsonObject(await res.json().catch(() => ({})));
  const resourceId = typeof body.resourceId === "string" ? body.resourceId : "";
  const expiresMs = Number(body.expiration);
  const expiresAt = Number.isFinite(expiresMs) && expiresMs > 0
    ? new Date(expiresMs).toISOString() : null;
  // created_at is the database's clock: it orders two registrations that run at once.
  await query(ctx.deps.query,
    `INSERT INTO google_calendar_channels (channel_id, user_id, resource_id, token_hash, expires_at, created_at)
     VALUES ($1,$2,$3,$4,$5,now())
     ON CONFLICT (channel_id) DO UPDATE SET resource_id = EXCLUDED.resource_id,
       token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at`,
    [channelId, ctx.user.id, resourceId, await sha256Hex(token), expiresAt]);
  const older = await query(ctx.deps.query,
    `DELETE FROM google_calendar_channels WHERE user_id = $1
       AND (created_at, channel_id) < (SELECT created_at, channel_id FROM google_calendar_channels WHERE channel_id = $2)
     RETURNING channel_id, resource_id`,
    [ctx.user.id, channelId]);
  await stopChannels(ctx, accessToken, older.rows);
  return { channelId, resourceId, expiresAt };
};

/**
 * N-70: register a Google push channel. This is an external write, so the AI tool is
 * ALWAYS_ASK and core requires its approved card on the act-as path.
 */
export const registerCalendarWatch = async (ctx: Ctx): Promise<Response> => {
  if (!watchOn(ctx) || !termsApply(ctx)) {throw featureOff();}
  const address = webhookAddress(ctx);
  if (!address) {throw new HttpError(503, "NOT_CONFIGURED", "calendar webhook URL is not configured");}
  const watch = await openWatch(ctx, address);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "calendar.watch.registered",
    trigger: "bot_turn",
    step: "registerCalendarWatch",
    actor: { kind: "bot_turn", userId: ctx.user.id },
    targetId: watch.channelId,
    args: { channelId: watch.channelId },
  });
  return data(200, watch, ctx.rid);
};

/**
 * Hourly: a channel lives 7 days at most, so one that ends within 24 hours is replaced. Not for a person whose
 * connection is gone or needs a new sign-in, who is deleting the account, or whom the terms rule stops. A person
 * who fails is taken again by the next run, until the channel has ended: after that the person asks again. A
 * refusal of Google ends the channel at once.
 */
export const renewCalendarWatches = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  // Without a request from outside, the address comes from the settings alone.
  const address = webhookAddress(ctx);
  let renewed = 0;
  let failed = 0;
  if (watchOn(ctx) && address) {
    const due = await query(ctx.deps.query,
      `SELECT c.user_id FROM google_calendar_channels c
         JOIN google_integrations g ON g.user_id = c.user_id AND g.needs_reauth IS NOT TRUE
         JOIN users u ON u.id = c.user_id AND u.deletion_requested_at IS NULL
       WHERE ${termsSql(ctx.env, ctx.now, "c.user_id")}
       GROUP BY c.user_id
       HAVING max(COALESCE(c.expires_at, c.created_at + interval '7 days')) <= $1::timestamptz
         AND max(COALESCE(c.expires_at, c.created_at + interval '7 days')) > $2::timestamptz
       ORDER BY max(c.expires_at)
       LIMIT 100`,
      [new Date(ctx.now.getTime() + 24 * 60 * 60 * 1000).toISOString(), ctx.now.toISOString()]);
    for (const row of due.rows) {
      try {
        await openWatch({ ...ctx, user: { ...ctx.user, id: String(row.user_id) } }, address);
        renewed += 1;
      } catch (error) {
        failed += 1;
        if (error instanceof WatchRefused) {
          await query(ctx.deps.query, "UPDATE google_calendar_channels SET expires_at = $2 WHERE user_id = $1",
            [String(row.user_id), ctx.now.toISOString()]);
        }
        console.error(`calendar watch not renewed: ${errorForLog(error)}`);
      }
    }
  }
  return data(200, { renewed, failed }, ctx.rid);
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
    `SELECT user_id, token_hash, expires_at <= $2::timestamptz AS ended
       FROM google_calendar_channels WHERE channel_id = $1`, [channelId, ctx.now.toISOString()]);
  if (!channel || !(await hashMatches(token, String(channel.token_hash)))) {
    throw new HttpError(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const userId = String(channel.user_id);
  // Answered as received, so Google does not send it again; nothing is recorded or marked stale.
  if (channel.ended === true || channel.ended === "t" || !await termsApplyTo(ctx, userId)) {return data(200, { received: true }, ctx.rid);}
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