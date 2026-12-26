import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, fieldError, parseUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import type { Ctx } from "../types.ts";
import { getJson, rowList, objectOf, routerCheck, gmailBeta, requireConnection, notFound, accessTokenFor } from "./google-client.ts";
import type { Row } from "./google-client.ts";
import { GM_COLS } from "./google-store.ts";
import type { MessageMeta } from "./google-store.ts";
import { errorForLog } from "../error-log.ts";

// Search adds the classification columns. Plain list reads keep their old shape and SQL.
const GM_SEARCH_COLS = "id, user_id, external_id, thread_id, application_id, sender, subject, snippet, received_at, mail_category, classified_at, created_at";
export type MessageList = { ids: Array<string>; next: string; history: string };

type MessageDto = {
  id: string;
  threadId: string;
  applicationId: string | null;
  sender: string;
  subject: string;
  snippet: string;
  receivedAt: string | null;
  createdAt: string | null;
  mailCategory?: string | null;
  classifiedAt?: string | null;
};

const messageDto = (row: Row): MessageDto => {
  const dto: MessageDto = {
    id: String(row.id),
    threadId: String(row.thread_id ?? ""),
    applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
    sender: String(row.sender ?? ""),
    subject: String(row.subject ?? ""),
    snippet: String(row.snippet ?? ""),
    receivedAt: ts(row.received_at),
    createdAt: ts(row.created_at),
  };
  // Only search reads select these columns; the old list/link shape stays unchanged.
  if ("mail_category" in row) {
    dto.mailCategory = (row.mail_category === null || row.mail_category === undefined) ? null : String(row.mail_category);
  }
  if ("classified_at" in row) {dto.classifiedAt = ts(row.classified_at);}
  return dto;
};

export const listMessageIds = async (ctx: Ctx, token: string, pageToken: string, size: number): Promise<MessageList> => {
  let url = "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=" + size;
  if (pageToken) {url += "&pageToken=" + encodeURIComponent(pageToken);}
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`gmail list failed: status ${status}`);}
  const messages = rowList(body.messages);
  return { ids: messages.map((m) => String(m.id)), next: String(body.nextPageToken ?? ""), history: String(body.historyId ?? "") };
};

export const getMessage = async (ctx: Ctx, token: string, id: string): Promise<MessageMeta> => {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(id)
    + "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date";
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {throw new Error(`gmail get failed: status ${status}`);}
  const meta: MessageMeta = {
    id: String(body.id ?? ""), threadId: String(body.threadId ?? ""), sender: "", subject: "", snippet: String(body.snippet ?? ""), receivedAt: null,
  };
  for (const h of rowList(objectOf(body.payload).headers)) {
    const name = String(h.name ?? "").toLowerCase();
    if (name === "from") {meta.sender = String(h.value ?? "");}
    else if (name === "subject") {meta.subject = String(h.value ?? "");}
  }
  const internal = String(body.internalDate ?? "");
  if (/^[+-]?\d+$/.test(internal.trim())) {meta.receivedAt = formatJsonTimestamp(new Date(Number(internal)));}
  return meta;
};

const queryUuid = (ctx: Ctx, name: string): string | null => {
  const raw = ctx.url.searchParams.get(name);
  if (!raw) {return null;}
  const id = parseUuid(raw);
  if (!id) {throw fieldError(name, "must be a UUID");}
  return id;
};

export const googleMessages = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  if (!gmailBeta(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "gmail sync is not enabled");}
  const applicationId = queryUuid(ctx, "applicationId");
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q.length > 200) {throw fieldError("q", "must be at most 200 characters");}
  const category = (ctx.url.searchParams.get("category") ?? "").trim().toUpperCase();
  if (category && !["RECRUITING", "INTERVIEW", "RESULT", "OTHER"].includes(category)) {
    throw fieldError("category", "must be RECRUITING, INTERVIEW, RESULT or OTHER");
  }
  const page = pageOf(ctx.url);
  await requireConnection(ctx);
  const where = ["user_id = $1"];
  const params: Array<unknown> = [ctx.user.id];
  if (applicationId) {
    params.push(applicationId);
    where.push(`application_id = $${params.length}`);
  }
  if (q) {
    params.push("%" + q.replaceAll(/[%_]/g, (ch) => `\\${ch}`) + "%");
    where.push(`(sender ILIKE $${params.length} OR subject ILIKE $${params.length} OR snippet ILIKE $${params.length})`);
  }
  if (category) {
    params.push(category);
    where.push(`mail_category = $${params.length}`);
  }
  return listPage(ctx.deps.query, ctx.rid, (q || category) ? GM_SEARCH_COLS : GM_COLS,
    "google_messages", where, params, page, messageDto);
};

const decodeBase64Url = (value: string): string => {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
};

const stripHtml = (html: string): string =>
  html.replaceAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();

/** First text/plain part, else the first text/html part, of a Gmail payload. */
const messageText = (payload: Row): string => {
  const mime = String(payload.mimeType ?? "");
  const body = objectOf(payload.body);
  if (mime === "text/plain" && typeof body.data === "string") {
    return decodeBase64Url(body.data);
  }
  for (const part of rowList(payload.parts)) {
    const text = messageText(part);
    if (text) {return text;}
  }
  if (mime === "text/html" && typeof body.data === "string") {
    return stripHtml(decodeBase64Url(body.data));
  }
  return "";
};

const fetchMessageText = async (ctx: Ctx, token: string, externalId: string): Promise<string> => {
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(externalId) + "?format=full";
  const { status, body } = await getJson(ctx, token, url);
  if (status !== 200) {return "";}
  return messageText(objectOf(body.payload)).slice(0, 100_000);
};

export const googleMessage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  routerCheck(ctx);
  if (!gmailBeta(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "gmail sync is not enabled");}
  const id = parseUuid(idRaw);
  if (!id) {throw fieldError("id", "must be a UUID");}
  const gi = await requireConnection(ctx);
  const message = await one(ctx.deps.query, `SELECT ${GM_SEARCH_COLS} FROM google_messages WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!message) {throw notFound();}
  let body = "";
  try {
    const access = await accessTokenFor(ctx, gi);
    body = await fetchMessageText(ctx, access.token, String(message.external_id));
  } catch (error) {
    console.error(`gmail message body not read: ${errorForLog(error)}`);
  }
  return data(200, { ...messageDto(message), body, bodyAvailable: body !== "" }, ctx.rid);
};

export const googleLinkMessage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = parseUuid(idRaw);
  const { values } = await strictBody(ctx.request, { applicationId: { kind: "uuid", required: true } });
  routerCheck(ctx);
  if (!id) {throw fieldError("id", "must be a UUID");}
  await requireConnection(ctx);
  const message = await one(ctx.deps.query, `SELECT ${GM_COLS} FROM google_messages WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!message) {throw notFound();}
  const app = await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [values.applicationId, ctx.user.id]);
  if (!app) {throw notFound();}
  const linked = await query(ctx.deps.query, "UPDATE google_messages SET application_id = $3 WHERE id = $1 AND user_id = $2", [id, ctx.user.id, values.applicationId]);
  if (!linked.rowCount) {throw new HttpError(500, "INTERNAL", "internal error");}
  return data(200, messageDto({ ...message, application_id: String(values.applicationId) }), ctx.rid);
};
