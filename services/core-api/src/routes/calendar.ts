import { isUndefinedColumn, one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, revisionUpdate, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const TYPES = new Set(["INTERVIEW", "DEADLINE", "FOLLOW_UP", "CUSTOM", "COFFEE_CHAT"]);

export const DEADLINE_EVENT_COLS = "id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, posting_id, created_at, updated_at";
/** The time of a deadline day's entry: its last minute in Korea. */
const deadlineAt = (day: string): string => `((${day} + time '23:59') AT TIME ZONE 'Asia/Seoul')`;
export const deadlineEventSelect = (user: string, application: string, now: string): string => {
  const at = deadlineAt("p.deadline");
  return `SELECT gen_random_uuid(), ${user}, 1, ${application}, 'DEADLINE', left(p.company || ' ' || p.title, 300), ${at}, ${at} + interval '1 minute', 'Asia/Seoul', 'POSTING', NULL, '', p.id, ${now}, ${now}`;
};
export const ON_DEADLINE_EVENT = "ON CONFLICT (user_id, posting_id) WHERE posting_id IS NOT NULL";

// Only an entry still at the old day follows: one the user moved stays. A reminder that would land in the past is dropped.
const REMIND_MOVED = "e.remind_at + make_interval(days => $3::date - $2::date)";
const MOVE_DEADLINE_EVENTS = `UPDATE calendar_events e SET starts_at = ${deadlineAt("$3::date")}, ends_at = ${deadlineAt("$3::date")} + interval '1 minute',
  remind_at = CASE WHEN ${REMIND_MOVED} > $4::timestamptz THEN ${REMIND_MOVED} END, revision = e.revision + 1, updated_at = $4::timestamptz
  WHERE e.posting_id = $1 AND e.source = 'POSTING' AND e.starts_at = ${deadlineAt("$2::date")}`;
export const moveDeadlineEvents = (q: Query, postingId: string, from: string, to: string, now: string) =>
  query(q, MOVE_DEADLINE_EVENTS, [postingId, from, to, now]);

export function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function eventDto(row: Row) {
  return {
    id: String(row.id),
    revision: Number(row.revision),
    applicationId: row.application_id === null || row.application_id === undefined ? null : String(row.application_id),
    type: String(row.type),
    title: String(row.title ?? ""),
    startsAt: ts(row.starts_at),
    endsAt: ts(row.ends_at),
    timeZone: String(row.time_zone ?? "UTC"),
    source: String(row.source ?? "LOCAL"),
    externalId: row.external_id === null || row.external_id === undefined ? null : String(row.external_id),
    notes: String(row.notes ?? ""),
    remindAt: ts(row.remind_at),
    location: (row.location === null || row.location === undefined) || row.location === "" ? null : String(row.location),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  };
}

function locationOf(value: unknown): string | null {
  if ((value === null || value === undefined) || value === "") {return null;}
  if (typeof value !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "must be a string", { field: "location" });}
  const trimmed = value.trim();
  if (!trimmed) {return null;}
  if (trimmed.length > 200) {throw new HttpError(400, "VALIDATION_ERROR", "must be at most 200 characters", { field: "location" });}
  return trimmed;
}

function parseTime(value: unknown, field: string): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be RFC3339", { field });
  }
  return new Date(value).toISOString();
}

export async function listEvents(ctx: Ctx): Promise<Response> {
  const from = ctx.url.searchParams.get("from");
  const to = ctx.url.searchParams.get("to");
  if (!from || !to) {throw new HttpError(400, "VALIDATION_ERROR", "from and to are required");}
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (Number.isNaN(fromMs)) {throw new HttpError(400, "VALIDATION_ERROR", "must be RFC3339", { field: "from" });}
  if (Number.isNaN(toMs)) {throw new HttpError(400, "VALIDATION_ERROR", "must be RFC3339", { field: "to" });}
  if (toMs <= fromMs) {throw new HttpError(400, "VALIDATION_ERROR", "must be after from", { field: "to" });}
  if (toMs - fromMs > 366 * 24 * 60 * 60 * 1000) {
    throw new HttpError(400, "VALIDATION_ERROR", "range must be at most 366 days", { field: "to" });
  }
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [ctx.user.id, new Date(fromMs).toISOString(), new Date(toMs).toISOString()];
  let sql = "SELECT id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at, to_jsonb(calendar_events) ->> 'remind_at' AS remind_at, to_jsonb(calendar_events) ->> 'location' AS location FROM calendar_events WHERE user_id = $1 AND starts_at >= $2 AND starts_at <= $3";
  // The Bot reads imported events only while the user agrees to the connection; Code (imported=false) never does.
  if (ctx.url.searchParams.get("imported") === "false") {
    sql += " AND source <> 'GOOGLE'";
  } else if (ctx.request.headers.has("x-push-act-as")) {
    sql += " AND connection_consented(user_id, source)";
  }
  const app = ctx.url.searchParams.get("applicationId");
  if (app) {
    params.push(requireUuid(app, "applicationId"));
    sql += ` AND application_id = $${params.length}`;
  }
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({ item: eventDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

export async function createEvent(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const type = String(body.type ?? "");
  const title = String(body.title ?? "");
  if (!TYPES.has(type)) {throw new HttpError(400, "VALIDATION_ERROR", "unsupported event type", { field: "type" });}
  if (title.length < 1 || title.length > 300) {
    throw new HttpError(400, "VALIDATION_ERROR", "title must be 1-300 characters", { field: "title" });
  }
  const starts = parseTime(body.startsAt, "startsAt");
  const ends = parseTime(body.endsAt, "endsAt");
  if (Date.parse(ends) <= Date.parse(starts)) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be after startsAt", { field: "endsAt" });
  }
  const tz = typeof body.timeZone === "string" && body.timeZone ? body.timeZone : "UTC";
  if (!validTz(tz)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid IANA time zone", { field: "timeZone" });}
  const notes = typeof body.notes === "string" ? body.notes : "";
  const remindAt = (body.remindAt === null || body.remindAt === undefined) || body.remindAt === "" ? null : parseTime(body.remindAt, "remindAt");
  const location = locationOf(body.location);
  let applicationId: string | null = null;
  if (body.applicationId !== null && body.applicationId !== undefined) {
    applicationId = requireUuid(String(body.applicationId), "applicationId");
    const app = await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [applicationId, ctx.user.id]);
    if (!app) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  }
  const id = ctx.rowId ?? crypto.randomUUID();
  const now = ctx.now.toISOString();
  const base = [id, ctx.user.id, applicationId, type, title, starts, ends, tz, notes];
  try {
    await query(ctx.deps.query,
      "INSERT INTO calendar_events (id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, remind_at, location, created_at, updated_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,'LOCAL',NULL,$9,$10,$11,$12,$12)",
      [...base, remindAt, location, now]);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    try {
      await query(ctx.deps.query,
        "INSERT INTO calendar_events (id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, remind_at, created_at, updated_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,'LOCAL',NULL,$9,$10,$11,$11)",
        [...base, remindAt, now]);
    } catch (error) {
      if (!isUndefinedColumn(error)) {throw error;}
      await query(ctx.deps.query,
        "INSERT INTO calendar_events (id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,'LOCAL',NULL,$9,$10,$10)",
        [...base, now]);
    }
  }
  return data(201, eventDto({
    id, revision: 1, application_id: applicationId, type, title, starts_at: starts, ends_at: ends,
    time_zone: tz, source: "LOCAL", external_id: null, notes, remind_at: remindAt, location, created_at: now, updated_at: now,
  }), ctx.rid);
}

export async function patchEvent(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  if (typeof body.expectedRevision !== "number") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  const current = await one(ctx.deps.query,
    "SELECT id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, to_jsonb(calendar_events) ->> 'location' AS location FROM calendar_events WHERE id = $1 AND user_id = $2",
    [id, ctx.user.id]);
  if (!current) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (Number(current.revision) !== body.expectedRevision) {
    throw new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current.revision) });
  }
  if (body.title !== null && body.title !== undefined) {
    if (typeof body.title !== "string" || body.title.length < 1 || body.title.length > 300) {
      throw new HttpError(400, "VALIDATION_ERROR", "title must be 1-300 characters", { field: "title" });
    }
    current.title = body.title;
  }
  if (body.startsAt !== null && body.startsAt !== undefined) {current.starts_at = parseTime(body.startsAt, "startsAt");}
  if (body.endsAt !== null && body.endsAt !== undefined) {current.ends_at = parseTime(body.endsAt, "endsAt");}
  if (Date.parse(String(current.ends_at)) <= Date.parse(String(current.starts_at))) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be after startsAt", { field: "endsAt" });
  }
  if (body.timeZone !== null && body.timeZone !== undefined) {
    if (typeof body.timeZone !== "string" || !validTz(body.timeZone)) {
      throw new HttpError(400, "VALIDATION_ERROR", "invalid IANA time zone", { field: "timeZone" });
    }
    current.time_zone = body.timeZone;
  }
  if (body.notes !== null && body.notes !== undefined) {current.notes = String(body.notes);}
  if (body.location !== null && body.location !== undefined) {current.location = locationOf(body.location);}
  const now = ctx.now.toISOString();
  const fields = [id, ctx.user.id, current.title, current.starts_at, current.ends_at, current.time_zone, current.notes];
  let updated: Row;
  try {
    updated = await revisionUpdate(ctx.deps.query, "calendar_events",
      "UPDATE calendar_events SET revision = revision + 1, title = $3, starts_at = $4, ends_at = $5, time_zone = $6, notes = $7, location = $8, updated_at = $9 WHERE id = $1 AND user_id = $2 AND revision = $10 RETURNING id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, remind_at, location, created_at, updated_at",
      [...fields, current.location ?? null, now, body.expectedRevision],
      id, ctx.user.id);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    updated = await revisionUpdate(ctx.deps.query, "calendar_events",
      "UPDATE calendar_events SET revision = revision + 1, title = $3, starts_at = $4, ends_at = $5, time_zone = $6, notes = $7, updated_at = $8 WHERE id = $1 AND user_id = $2 AND revision = $9 RETURNING id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, remind_at, created_at, updated_at",
      [...fields, now, body.expectedRevision],
      id, ctx.user.id);
  }
  updated.location = current.location ?? null;
  return data(200, eventDto(updated), ctx.rid);
}

export async function deleteEvent(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  if (typeof body.expectedRevision !== "number") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  const gone = await one(ctx.deps.query,
    "DELETE FROM calendar_events WHERE id = $1 AND user_id = $2 AND revision = $3 RETURNING id",
    [id, ctx.user.id, body.expectedRevision]);
  if (gone) {return new Response(null, { status: 204, headers: { "x-request-id": ctx.rid } });}
  const current = await one(ctx.deps.query, "SELECT revision FROM calendar_events WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
  if (!current) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  throw new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current.revision) });
}
