import { blockedBetween, readable } from "../blocks.ts";
import { errorInfo, isUndefinedColumn, one, query } from "../db.ts";
import type { DbValue, Row } from "../db.ts";
import { isJsonObject } from "../json.ts";
import { langOf } from "../reply-lang.ts";
import { asBool, data, fieldError, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { unprocessable, notFound, readObject, rejectFields, textOf, boolOf, httpsUrl, jsonObject, senderActs, offerStays } from "./recruiting-shared.ts";
import { listBookmarks, listPostingViews, listPostingDocumentStatus, listSuggestedExperiences, listCareerTopics, listMatchChips } from "./me-career.ts";

const LINK_KINDS = new Set(["job", "github", "portfolio", "blog", "other"]);

const TONES = new Set(["as_is", "professional", "confident", "concise", "technical", "friendly"]);

const VISIBILITY = new Set(["everyone", "followers", "private"]);

const CONTACT = new Set(["accepted", "followers", "everyone", "private"]);

const AI_ACCESS_MODES = new Set(["ALWAYS_ASK", "AUTO", "BYPASS", "READ_ONLY"]);

// Same address rule as the AI service's _canon: one trailing slash, scheme and host case do not make
// a different link. Path and query are kept as they are.
function canonUrl(url: string): string {
  const trimmed = url.endsWith("/") ? url.slice(0, -1) : url;
  const at = trimmed.indexOf("://");
  if (at < 0) {return trimmed;}
  const rest = trimmed.slice(at + 3);
  const slash = rest.indexOf("/");
  const host = slash < 0 ? rest : rest.slice(0, slash);
  return trimmed.slice(0, at).toLowerCase() + "://" + host.toLowerCase() + (slash < 0 ? "" : rest.slice(slash));
}

function inferKind(url: string): string {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return "other"; }
  if (host === "github.com" || host.endsWith(".github.com")) {return "github";}
  if (/(^|\.)((velog\.io)|(tistory\.com)|(medium\.com)|(blogspot\.com)|(brunch\.co\.kr))$/.test(host)) {return "blog";}
  if (/(^|\.)((notion\.site)|(notion\.so)|(behance\.net)|(dribbble\.com))$/.test(host)) {return "portfolio";}
  return "other";
}

function linkDto(row: Row) {
  return {
    id: String(row.id),
    kind: String(row.kind ?? "other"),
    url: String(row.url ?? ""),
    title: String(row.title ?? ""),
    status: String(row.status ?? "READ"),
    fitCount: Number(row.fit_count ?? 0),
    aiRead: asBool(row.ai_read),
    createdAt: ts(row.created_at),
  };
}

async function listLinks(ctx: Ctx): Promise<Response> {
  const page = pageOf(ctx.url);
  const kind = ctx.url.searchParams.get("kind");
  if (kind && !LINK_KINDS.has(kind)) {throw unprocessable("kind", "unsupported kind");}
  const params: Array<unknown> = [ctx.user.id];
  let sql = "SELECT id, kind, url, title, status, fit_count, ai_read, created_at FROM user_links WHERE user_id = $1 AND deleted_at IS NULL";
  if (kind) {
    params.push(kind);
    sql += ` AND kind = $${params.length}`;
  }
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({ item: linkDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

async function createLink(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "id", "status", "fitCount"]);
  const url = textOf(body.url, "url", 1, 2000);
  if (!httpsUrl(url)) {throw fieldError("url", "must be an http(s) URL without credentials");}
  const kind = (body.kind === null || body.kind === undefined) || body.kind === "" ? inferKind(url) : String(body.kind);
  if (!LINK_KINDS.has(kind)) {throw unprocessable("kind", "unsupported kind");}
  const title = textOf(body.title ?? "", "title", 0, 300);
  const aiRead = (body.aiRead === null || body.aiRead === undefined) ? false : boolOf(body.aiRead, "aiRead");
  const wanted = canonUrl(url);
  const existing = (await query(ctx.deps.query,
    "SELECT id, kind, url, title, status, fit_count, ai_read, created_at FROM user_links WHERE user_id = $1 AND deleted_at IS NULL",
    [ctx.user.id])).rows.find((row) => canonUrl(String(row.url ?? "")) === wanted);
  if (existing) {return data(200, linkDto(existing), ctx.rid);}
  const id = crypto.randomUUID();
  const now = ctx.now.toISOString();
  const status = "READ";
  await query(ctx.deps.query,
    "INSERT INTO user_links (id, user_id, kind, url, title, status, fit_count, ai_read, created_at) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8)",
    [id, ctx.user.id, kind, url, title, status, aiRead, now]);
  return data(201, linkDto({ id, kind, url, title, status, fit_count: 0, ai_read: aiRead, created_at: now }), ctx.rid);
}

/** A deleted link keeps its row, stamped with the delete time, until the retention purge. False when the caller has no such live link. */
export const softDeleteLink = async (ctx: Ctx, id: string): Promise<boolean> =>
  (await one(ctx.deps.query, "UPDATE user_links SET deleted_at = $3 WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id", [id, ctx.user.id, ctx.now.toISOString()])) !== null;

/** Undoes `softDeleteLink`. The restored link, or null when the caller has no deleted link with this id. */
export const undeleteLink = (ctx: Ctx, id: string): Promise<Row | null> =>
  one(ctx.deps.query, "UPDATE user_links SET deleted_at = NULL WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL RETURNING id, kind, url, title, status, fit_count, ai_read, created_at", [id, ctx.user.id]);

async function deleteLink(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  // A repeat answers 204 like DELETE /materials/link/{id}.
  if (!(await softDeleteLink(ctx, id)) && !(await one(ctx.deps.query, "SELECT 1 FROM user_links WHERE user_id = $1 AND id = $2 AND deleted_at IS NOT NULL", [ctx.user.id, id]))) {throw notFound();}
  return noContent(ctx.rid);
}

async function restoreLink(ctx: Ctx, idRaw: string): Promise<Response> {
  const row = await undeleteLink(ctx, requireUuid(idRaw, "id"));
  if (!row) {throw notFound();}
  return data(200, linkDto(row), ctx.rid);
}

const updateLink = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "id", "status", "fitCount"]);
  const url = "url" in body ? textOf(body.url, "url", 1, 2000) : null;
  if ((url !== null && url !== undefined) && !httpsUrl(url)) {throw fieldError("url", "must be an http(s) URL without credentials");}
  const kind = "kind" in body ? String(body.kind) : null;
  if ((kind !== null && kind !== undefined) && !LINK_KINDS.has(kind)) {throw unprocessable("kind", "unsupported kind");}
  const title = "title" in body ? textOf(body.title ?? "", "title", 0, 300) : null;
  const aiRead = "aiRead" in body ? boolOf(body.aiRead, "aiRead") : null;
  const row = await one(ctx.deps.query,
    `UPDATE user_links SET title = COALESCE($3, title), kind = COALESCE($4, kind), url = COALESCE($5, url), ai_read = COALESCE($6, ai_read) WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id, kind, url, title, status, fit_count, ai_read, created_at`,
    [id, ctx.user.id, title, kind, url, aiRead]);
  if (!row) {throw notFound();}
  return data(200, linkDto(row), ctx.rid);
};

async function registerDevice(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const token = textOf(body.token, "token", 1, 4096);
  if (body.platform !== "ios" && body.platform !== "android") {throw unprocessable("platform", "unsupported platform");}
  const app = body.app === undefined ? "push" : body.app;
  if (app !== "push" && app !== "push-bot") {throw unprocessable("app", "unsupported app");}
  // A push token belongs to one device; after an account switch the old account must stop receiving its pushes.
  await query(ctx.deps.query,
    `WITH moved AS (DELETE FROM user_devices WHERE token = $2 AND user_id <> $1)
     INSERT INTO user_devices (user_id, token, platform, created_at, app) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, token) DO UPDATE SET platform = EXCLUDED.platform, app = EXCLUDED.app`,
    [ctx.user.id, token, body.platform, ctx.now.toISOString(), app]);
  return data(201, { token, platform: body.platform, app }, ctx.rid);
}

async function unregisterDevice(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  return deleteDevice(ctx, textOf(body.token, "token", 1, 4096));
}

// For apps released before POST /me/devices/unregister: a token in a path ends up in logs outside our control.
async function deleteDeviceByPath(ctx: Ctx, tokenRaw: string): Promise<Response> {
  let token: string;
  try { token = decodeURIComponent(tokenRaw); } catch { throw fieldError("token", "invalid device token"); }
  return deleteDevice(ctx, token);
}

async function deleteDevice(ctx: Ctx, token: string): Promise<Response> {
  await query(ctx.deps.query, "DELETE FROM user_devices WHERE user_id = $1 AND token = $2", [ctx.user.id, token]);
  return noContent(ctx.rid);
}

function notificationDto(row: Row) {
  const stored = jsonObject(row.target);
  return {
    id: String(row.id),
    type: String(row.type ?? ""),
    title: String(row.title ?? ""),
    body: String(row.body ?? ""),
    source: String(row.source ?? "push"),
    target: stored.kind === "job" && row.conversation_id ? { kind: "conversation", id: String(row.conversation_id) } : stored,
    readAt: ts(row.read_at),
    createdAt: ts(row.created_at),
  };
}

function sourceFilter(url: URL): "bot" | "push" | null {
  const source = url.searchParams.get("source");
  if (source === null) {return null;}
  if (source !== "bot" && source !== "push") {throw fieldError("source", "must be bot or push");}
  return source;
}

// A comment or offer notice behind a block, about something hidden, or about an offer the reader does not act for, is left out,
// as one of a deleted comment is gone. The row stays, so it comes back with the block or the membership.
const readableNotice = `NOT EXISTS (SELECT 1 FROM offers no WHERE no.id = CASE WHEN notifications.target->>'kind' = 'offer' THEN (notifications.target->>'id')::uuid END
    AND (${blockedBetween("no.sender_id", "no.profile_user_id")} OR (no.sender_id = $1 AND NOT ${senderActs("no")}) OR NOT ${offerStays("no")}))
  AND NOT EXISTS (SELECT 1 FROM posts np WHERE np.id = CASE WHEN notifications.target->>'kind' = 'post' THEN (notifications.target->>'id')::uuid END
    AND NOT ${readable("$1", "np")})
  AND NOT EXISTS (SELECT 1 FROM post_comments nc WHERE nc.id = CASE WHEN notifications.target->>'kind' = 'post' THEN (notifications.target->>'commentId')::uuid END
    AND NOT ${readable("$1", "nc")})`;

const unreadNotifications = async (ctx: Ctx): Promise<Response> => {
  const source = sourceFilter(ctx.url);
  const row = await one(ctx.deps.query,
    "SELECT count(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL AND ($2::text IS NULL OR source = $2::text OR type = 'NOTICE') AND " + readableNotice,
    [ctx.user.id, source]);
  return data(200, { count: Number(row?.count ?? 0) }, ctx.rid);
};

async function listNotifications(ctx: Ctx): Promise<Response> {
  const page = pageOf(ctx.url);
  const source = sourceFilter(ctx.url);
  const params: Array<unknown> = [ctx.user.id, source];
  let sql = "SELECT id, type, title, body, source, target, conversation_id, read_at, created_at FROM notifications WHERE user_id = $1 AND ($2::text IS NULL OR source = $2::text OR type = 'NOTICE') AND " + readableNotice;
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({ item: notificationDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

const CURRENT_NOTICE = `SELECT key, title, body, target->>'url' AS url, effective_on::text AS effective_on, payload->'en' AS en FROM notice_broadcasts
  WHERE effective_on > ($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date AND (user_ids IS NULL OR $1::uuid = ANY(user_ids))
    AND publish_at <= $2::timestamptz AND withdrawn_at IS NULL
  ORDER BY created_at DESC LIMIT 1`;

const englishDay = (iso: string): string => {
  const [year, month, day] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, day)));
};

const withEnglishDay = (text: string, day: string): string => text.replaceAll("{effectiveOn}", day);

const englishCopy = (value: DbValue | undefined): { title: string; body: string; url: string | null } | null => {
  if (!isJsonObject(value) || typeof value.title !== "string" || typeof value.body !== "string") {return null;}
  return { title: value.title, body: value.body, url: typeof value.url === "string" ? value.url : null };
};

const currentNotice = async (ctx: Ctx): Promise<Response> => {
  const row = await one(ctx.deps.query, CURRENT_NOTICE, [ctx.user.id, ctx.now.toISOString()]);
  if (!row) {return data(200, null, ctx.rid);}
  let title = String(row.title);
  let body = String(row.body);
  let url = String(row.url ?? "");
  const copy = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale) === "en" ? englishCopy(row.en) : null;
  if (copy) {
    const day = englishDay(String(row.effective_on));
    title = withEnglishDay(copy.title, day);
    body = withEnglishDay(copy.body, day);
    url = withEnglishDay(copy.url ?? url, day);
  }
  return data(200, { key: String(row.key), title, body, url, effectiveOn: String(row.effective_on) }, ctx.rid);
};

async function readNotifications(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const now = ctx.now.toISOString();
  if (body.all === true) {
    await query(ctx.deps.query, "UPDATE notifications SET read_at = $2 WHERE user_id = $1 AND read_at IS NULL", [ctx.user.id, now]);
    return noContent(ctx.rid);
  }
  if (!Array.isArray(body.ids)) {throw fieldError("ids", "must be an array");}
  const ids = body.ids.map((id) => requireUuid(String(id), "ids"));
  if (ids.length) {
    await query(ctx.deps.query,
      String.raw`UPDATE notifications SET read_at = $3 WHERE user_id = $1 AND id = ANY(string_to_array($2, E'\x1f')::uuid[]) AND read_at IS NULL`,
      [ctx.user.id, ids.join("\u001f"), now]);
  }
  return noContent(ctx.rid);
}

function settingsDto(row: Row) {
  return {
    notifyDeadline: asBool(row.notify_deadline),
    notifyOffer: asBool(row.notify_offer),
    notifyComment: asBool(row.notify_comment),
    notifyAiDone: asBool(row.notify_ai_done),
    notifyApplicationStage: (row.notify_application_stage === null || row.notify_application_stage === undefined) ? true : asBool(row.notify_application_stage),
    locale: String(row.locale ?? "ko"),
    profilePublic: asBool(row.profile_public),
    careerStatusVisibility: String(row.career_status_visibility ?? "everyone"),
    hideFromCurrentCompany: asBool(row.hide_from_current_company),
    contactVisibility: String(row.contact_visibility ?? "accepted"),
    defaultTone: String(row.default_tone ?? "as_is"),
    allowAiReadMyFiles: asBool(row.allow_ai_read_my_files),
    aiAccessMode: (row.ai_access_mode === null || row.ai_access_mode === undefined) || row.ai_access_mode === "" ? "AUTO" : String(row.ai_access_mode),
  };
}

const SETTINGS_SELECT = `SELECT s.notify_deadline, s.notify_offer, s.notify_comment, s.notify_ai_done, s.notify_application_stage, u.locale, s.profile_public,
            s.career_status_visibility, s.hide_from_current_company, s.contact_visibility, s.default_tone,
            s.allow_ai_read_my_files, to_jsonb(s) ->> 'ai_access_mode' AS ai_access_mode
     FROM user_settings s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1`;

const SETTINGS_WRITE_KEYS = [
  ["notifyDeadline", "notify_deadline"],
  ["notifyOffer", "notify_offer"],
  ["notifyComment", "notify_comment"],
  ["notifyAiDone", "notify_ai_done"],
  ["notifyApplicationStage", "notify_application_stage"],
  ["profilePublic", "profile_public"],
  ["careerStatusVisibility", "career_status_visibility"],
  ["hideFromCurrentCompany", "hide_from_current_company"],
  ["contactVisibility", "contact_visibility"],
  ["defaultTone", "default_tone"],
  ["allowAiReadMyFiles", "allow_ai_read_my_files"],
  ["aiAccessMode", "ai_access_mode"],
] as const;

const LEGACY_SETTINGS_COLUMNS = ["ai_access_mode", "notify_application_stage"];

async function updateSettings(ctx: Ctx, changes: ReadonlyArray<readonly [string, unknown]>): Promise<void> {
  const params: Array<unknown> = [ctx.user.id];
  const sets: Array<string> = [];
  for (const [column, value] of changes) {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  params.push(ctx.now.toISOString());
  sets.push(`updated_at = $${params.length}`);
  await query(ctx.deps.query, `UPDATE user_settings SET ${sets.join(", ")} WHERE user_id = $1`, params);
}

async function loadSettings(ctx: Ctx): Promise<Row> {
  await query(ctx.deps.query, "INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [ctx.user.id]);
  try {
    const row = await one(ctx.deps.query, SETTINGS_SELECT, [ctx.user.id]);
    if (!row) {throw notFound();}
    return row;
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    const row = await one(ctx.deps.query, SETTINGS_SELECT.replace("s.notify_application_stage, ", ""), [ctx.user.id]);
    if (!row) {throw notFound();}
    return row;
  }
}

async function getSettings(ctx: Ctx): Promise<Response> {
  return data(200, settingsDto(await loadSettings(ctx)), ctx.rid);
}

async function patchSettings(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const current = await loadSettings(ctx);
  const next = { ...current };
  if ("notifyDeadline" in body) {next.notify_deadline = boolOf(body.notifyDeadline, "notifyDeadline");}
  if ("notifyOffer" in body) {next.notify_offer = boolOf(body.notifyOffer, "notifyOffer");}
  if ("notifyComment" in body) {next.notify_comment = boolOf(body.notifyComment, "notifyComment");}
  if ("notifyAiDone" in body) {next.notify_ai_done = boolOf(body.notifyAiDone, "notifyAiDone");}
  if ("notifyApplicationStage" in body) {next.notify_application_stage = boolOf(body.notifyApplicationStage, "notifyApplicationStage");}
  if ("profilePublic" in body) {next.profile_public = boolOf(body.profilePublic, "profilePublic");}
  if ("hideFromCurrentCompany" in body) {next.hide_from_current_company = boolOf(body.hideFromCurrentCompany, "hideFromCurrentCompany");}
  if ("allowAiReadMyFiles" in body) {next.allow_ai_read_my_files = boolOf(body.allowAiReadMyFiles, "allowAiReadMyFiles");}
  if ("careerStatusVisibility" in body) {
    if (typeof body.careerStatusVisibility !== "string" || !VISIBILITY.has(body.careerStatusVisibility)) {
      throw unprocessable("careerStatusVisibility", "unsupported careerStatusVisibility");
    }
    next.career_status_visibility = body.careerStatusVisibility;
  }
  if ("contactVisibility" in body) {
    if (typeof body.contactVisibility !== "string" || !CONTACT.has(body.contactVisibility)) {
      throw unprocessable("contactVisibility", "unsupported contactVisibility");
    }
    next.contact_visibility = body.contactVisibility;
  }
  if ("defaultTone" in body) {
    if (typeof body.defaultTone !== "string" || !TONES.has(body.defaultTone)) {throw unprocessable("defaultTone", "unsupported defaultTone");}
    next.default_tone = body.defaultTone;
  }
  if ("locale" in body) {
    if (body.locale !== "ko" && body.locale !== "en") {throw unprocessable("locale", "unsupported locale");}
    await query(ctx.deps.query, "UPDATE users SET locale = $2, locale_chosen = true WHERE id = $1", [ctx.user.id, body.locale]);
    next.locale = body.locale;
  }
  if ("aiAccessMode" in body) {
    if (typeof body.aiAccessMode !== "string" || !AI_ACCESS_MODES.has(body.aiAccessMode)) {
      throw fieldError("aiAccessMode", "must be ALWAYS_ASK, AUTO, BYPASS, or READ_ONLY");
    }
    next.ai_access_mode = body.aiAccessMode;
  }
  const changes: Array<readonly [string, unknown]> = [];
  for (const [key, column] of SETTINGS_WRITE_KEYS) {
    if (key in body && next[column] !== current[column]) {changes.push([column, next[column]]);}
  }
  let pending = changes;
  while (pending.length > 0) {
    try {
      await updateSettings(ctx, pending);
      break;
    } catch (error) {
      if (!isUndefinedColumn(error)) {throw error;}
      const message = `${errorInfo(error).message || ""} ${String(error)}`;
      const missing = LEGACY_SETTINGS_COLUMNS.find((column) =>
        message.includes(column) && pending.some(([name]) => name === column));
      if (missing === undefined) {throw error;}
      pending = pending.filter(([column]) => column !== missing);
    }
  }
  return data(200, settingsDto(await loadSettings(ctx)), ctx.rid);
}

export const dispatchMe = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/me/links" && method === "GET") {return listLinks(ctx);}
  if (path === "/api/v1/me/links" && method === "POST") {return createLink(ctx);}
  const link = path.match(/^\/api\/v1\/me\/links\/([^/]+)$/);
  if (link && method === "PATCH") {return updateLink(ctx, link[1]);}
  if (link && method === "DELETE") {return deleteLink(ctx, link[1]);}
  const restore = path.match(/^\/api\/v1\/me\/links\/([^/]+)\/restore$/);
  if (restore && method === "POST") {return restoreLink(ctx, restore[1]);}
  if (path === "/api/v1/me/devices" && method === "POST") {return registerDevice(ctx);}
  if (path === "/api/v1/me/devices/unregister" && method === "POST") {return unregisterDevice(ctx);}
  const device = path.match(/^\/api\/v1\/me\/devices\/([^/]+)$/);
  if (device && method === "DELETE") {return deleteDeviceByPath(ctx, device[1]);}
  if (path === "/api/v1/me/notice" && method === "GET") {return currentNotice(ctx);}
  if (path === "/api/v1/me/notifications/unread" && method === "GET") {return unreadNotifications(ctx);}
  if (path === "/api/v1/me/notifications" && method === "GET") {return listNotifications(ctx);}
  if (path === "/api/v1/me/notifications/read" && method === "POST") {return readNotifications(ctx);}
  if (path === "/api/v1/me/settings" && method === "GET") {return getSettings(ctx);}
  if (path === "/api/v1/me/settings" && method === "PATCH") {return patchSettings(ctx);}
  if (path === "/api/v1/me/bookmarks" && method === "GET") {return listBookmarks(ctx);}
  if (path === "/api/v1/me/posting-views" && method === "GET") {return listPostingViews(ctx);}
  if (path === "/api/v1/me/posting-document-status" && method === "GET") {return listPostingDocumentStatus(ctx);}
  if (path === "/api/v1/me/suggested-experiences" && method === "GET") {return listSuggestedExperiences(ctx);}
  if (path === "/api/v1/me/career-topics" && method === "GET") {return listCareerTopics(ctx);}
  if (path === "/api/v1/me/match-chips" && method === "GET") {return listMatchChips(ctx);}
  return null;
};
