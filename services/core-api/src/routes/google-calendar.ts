import { auditActorFromRequest, recordAuditEvent } from "../audit.ts";
import { parseTimeField, strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, parseUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { EVENT_COLS, persistSync } from "./google-store.ts";
import type { GoogleEvent } from "./google-store.ts";
import { getJson, rowList, objectOf, http, configured, loadIntegration, accessTokenFor, routerCheck, requireConnection, SCOPE_CALENDAR, integrationRequired, providerError } from "./google-client.ts";
import type { Row } from "./google-client.ts";
import { errorForLog } from "../error-log.ts";

/** The only part of a Google calendar that is kept. The Bot names the same days (AI: tools.py GOOGLE_DAYS_BACK/AHEAD). */
const CALENDAR_DAYS_BACK = 30;
const CALENDAR_DAYS_AHEAD = 180;
export type EventList = { events: Array<GoogleEvent>; page: string; calendarName: string };

const eventDto = (row: Row) => ({
  id: String(row.id),
  revision: Number(row.revision),
  applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
  type: String(row.type),
  title: String(row.title ?? ""),
  startsAt: ts(row.starts_at),
  endsAt: ts(row.ends_at),
  timeZone: String(row.time_zone ?? "UTC"),
  source: String(row.source ?? "LOCAL"),
  externalId: (row.external_id === null || row.external_id === undefined) ? null : String(row.external_id),
  notes: String(row.notes ?? ""),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});

const googleTime = (dateTime: string, date: string): string => {
  if (dateTime) {
    try { return parseTimeField(dateTime, "dateTime"); } catch (error) { console.error(`calendar dateTime not read: ${errorForLog(error)}`); }
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    try { return parseTimeField(date, "date"); } catch (error) { console.error(`calendar date not read: ${errorForLog(error)}`); }
  }
  return formatJsonTimestamp(new Date(0));
};

/** Every sync reads the whole window: a sync token would never report an event that only moved into it with time. */
export const listEvents = async (ctx: Ctx, token: string, pageToken: string): Promise<EventList> => {
  const day = (days: number): string => encodeURIComponent(new Date(ctx.now.getTime() + days * 86_400_000).toISOString());
  let url = "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=2500&singleEvents=true"
    + `&timeMin=${day(-CALENDAR_DAYS_BACK)}&timeMax=${day(CALENDAR_DAYS_AHEAD)}`;
  if (pageToken) {url += "&pageToken=" + encodeURIComponent(pageToken);}
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`calendar list failed: status ${status}`);}
  const items = rowList(body.items);
  const events = items.map((it) => {
    const start = objectOf(it.start);
    const end = objectOf(it.end);
    return {
      id: String(it.id ?? ""), status: String(it.status ?? ""), summary: String(it.summary ?? ""),
      timeZone: String(start.timeZone ?? ""),
      startsAt: googleTime(String(start.dateTime ?? ""), String(start.date ?? "")),
      endsAt: googleTime(String(end.dateTime ?? ""), String(end.date ?? "")),
    };
  });
  return { events, page: String(body.nextPageToken ?? ""),
    calendarName: String(body.summary ?? "").trim().slice(0, 200) };
};

/** Ends channels at Google. One that stays there posts to a row that is gone, gets 401 and ends within 7 days. */
export const stopChannels = async (ctx: Ctx, token: string, channels: ReadonlyArray<Row>): Promise<void> => {
  for (const channel of channels) {
    try {
      const res = await http(ctx)("https://www.googleapis.com/calendar/v3/channels/stop", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ id: String(channel.channel_id), resourceId: String(channel.resource_id) }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {console.warn(`calendar channel not stopped: status ${res.status}`);}
    } catch {
      console.warn("calendar channel not stopped: no answer");
    }
  }
};

/** Before a disconnect or a deleted account takes the token and the rows. Best effort: never throws. */
export const stopCalendarWatches = async (ctx: Ctx): Promise<void> => {
  try {
    const channels = (await query(ctx.deps.query,
      "SELECT channel_id, resource_id FROM google_calendar_channels WHERE user_id = $1", [ctx.user.id])).rows;
    if (!channels.length || !configured(ctx)) {return;}
    const gi = await loadIntegration(ctx);
    if (gi) {await stopChannels(ctx, (await accessTokenFor(ctx, gi)).token, channels);}
  } catch {
    console.warn("calendar channels not stopped: no working token");
  }
};

const queryTime = (ctx: Ctx, name: string): string | null => {
  const raw = ctx.url.searchParams.get(name);
  return raw ? parseTimeField(raw, name) : null;
};

export const googleEvents = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  const from = queryTime(ctx, "from");
  const to = queryTime(ctx, "to");
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q.length > 200) {throw fieldError("q", "must be at most 200 characters");}
  const page = pageOf(ctx.url);
  await requireConnection(ctx);
  const where = ["user_id = $1"];
  const params: Array<unknown> = [ctx.user.id];
  for (const [value, clause] of [[from, "starts_at >="], [to, "starts_at <="]] as const) {
    if (value === null) {continue;}
    params.push(value);
    where.push(`${clause} $${params.length}`);
  }
  if (q) {
    params.push("%" + q.replaceAll(/[%_]/g, (ch) => `\\${ch}`) + "%");
    where.push(`title ILIKE $${params.length}`);
  }
  params.push("GOOGLE");
  where.push(`source = $${params.length}`);
  return listPage(ctx.deps.query, ctx.rid, EVENT_COLS, "calendar_events", where, params, page, eventDto);
};

/**
 * What fell out of the window goes, and so does everything of a user whose sync has not worked for 30 days:
 * each sync that works stamps updated_at on every event it keeps.
 */
export const purgeOldGoogleEvents = async (q: Query): Promise<number> => {
  const result = await q(`DELETE FROM calendar_events WHERE id IN (
    SELECT id FROM calendar_events WHERE source = 'GOOGLE'
      AND (ends_at < now() - make_interval(days => $1) OR updated_at < now() - interval '30 days') LIMIT 5000)`, [CALENDAR_DAYS_BACK]);
  return result.rowCount ?? 0;
};

const GOOGLE_EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export const googleCreateEvent = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.GOOGLE_CALENDAR_ENABLED !== "true" || !termsApply(ctx)) {
    throw new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");
  }
  routerCheck(ctx);
  const { values } = await strictBody(ctx.request, {
    title: { kind: "str", required: true },
    startsAt: { kind: "str", required: true },
    endsAt: { kind: "str", required: true },
  });
  const title = String(values.title);
  if (title.length < 1 || title.length > 300) {throw fieldError("title", "must be 1 to 300 characters");}
  const startsAt = parseTimeField(String(values.startsAt), "startsAt");
  const endsAt = parseTimeField(String(values.endsAt), "endsAt");
  if (Date.parse(endsAt) <= Date.parse(startsAt)) {throw fieldError("endsAt", "must be after startsAt");}
  const gi = await requireConnection(ctx);
  if (!gi.scopes.includes(SCOPE_CALENDAR)) {throw integrationRequired();}
  const { token: accessToken } = await accessTokenFor(ctx, gi);
  const key = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  const eventId = (key ?? crypto.randomUUID()).replaceAll("-", "").toLowerCase();
  const requested = {
    id: eventId,
    summary: title,
    start: { dateTime: startsAt },
    end: { dateTime: endsAt },
  };
  const res = await http(ctx)(GOOGLE_EVENTS, {
    method: "POST",
    headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
    body: JSON.stringify(requested),
  });
  let body: Row;
  if (res.status === 409) {
    const existing = await getJson(ctx, accessToken, GOOGLE_EVENTS + "/" + eventId);
    if (existing.status !== 200) {throw providerError("calendar event was not added");}
    body = existing.body;
  } else if (res.status >= 200 && res.status < 300) {
    body = objectOf(await res.json().catch(() => ({})));
  } else {
    throw providerError("calendar event was not added");
  }
  const start = objectOf(body.start);
  const end = objectOf(body.end);
  const event: GoogleEvent = {
    id: String(body.id ?? eventId),
    status: String(body.status ?? "confirmed"),
    summary: String(body.summary ?? title),
    timeZone: String(start.timeZone ?? ""),
    startsAt: start.dateTime || start.date
      ? googleTime(String(start.dateTime ?? ""), String(start.date ?? ""))
      : startsAt,
    endsAt: end.dateTime || end.date
      ? googleTime(String(end.dateTime ?? ""), String(end.date ?? ""))
      : endsAt,
  };
  const now = ts(ctx.now);
  await persistSync(ctx, [], [event], now, false);
  const row = await one(ctx.deps.query,
    `SELECT ${EVENT_COLS} FROM calendar_events WHERE user_id = $1 AND source = 'GOOGLE' AND external_id = $2`,
    [ctx.user.id, event.id]);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  const actor = auditActorFromRequest(ctx.request, ctx.user.id);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "calendar.event.created",
    trigger: actor.kind === "bot_turn" ? "bot_turn" : "user",
    step: "googleCreateEvent",
    actor,
    targetId: String(row.id),
    args: { title, startsAt, endsAt },
  });
  return data(201, eventDto(row), ctx.rid);
};
