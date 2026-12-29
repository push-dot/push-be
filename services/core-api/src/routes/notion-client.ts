import { outside } from "../outside.ts";
import { bytesToBase64 } from "../crypto.ts";
import { one, query } from "../db.ts";
import { HttpError } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { formatJsonTimestamp } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import { termsApply } from "../switches.ts";
import type { Lang } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";

export const API = "https://api.notion.com/v1";
export const TOKEN_URL = API + "/oauth/token";
const NOTION_VERSION = "2022-06-28";
export const TOKEN_PURPOSE = "notion";
const PAGE_PATH = /^\/pages\/[0-9a-f-]{32,36}$/;
const BLOCKS_PATH = /^\/blocks\/[0-9a-f-]{32,36}\/children$/;
const PAGE_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "notion is not enabled");
export const notConfigured = (): HttpError => new HttpError(503, "NOT_CONFIGURED", "notion is not configured");
export const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const providerError = (): HttpError => new HttpError(502, "PROVIDER_ERROR", "provider token exchange failed");
const reconnectRequired = (): HttpError =>
  new HttpError(409, "NOTION_RECONNECT_REQUIRED", "notion connection was revoked or expired");

export const switchedOn = (ctx: Ctx): boolean => ctx.env.NOTION_ENABLED === "true" || ctx.env.NOTION_ENABLED === "1";
// Disconnecting asks neither: a user can always remove a connection.
export const enabled = (ctx: Ctx): boolean => switchedOn(ctx) && termsApply(ctx);
export const configured = (ctx: Ctx): boolean =>
  Boolean(ctx.env.NOTION_CLIENT_ID && ctx.env.NOTION_CLIENT_SECRET && ctx.env.TOKEN_ENCRYPTION_KEY);
export const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));
export const needsReauth = (value: unknown): boolean => value === true || value === "t";

export const normalizePageId = (value: string): string | null => {
  const trimmed = value.trim();
  if (!PAGE_ID_PATTERN.test(trimmed)) {return null;}
  const hex = trimmed.replaceAll("-", "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const richText = (value: unknown): string => {
  if (!Array.isArray(value)) {return "";}
  return value.map((item) => {
    const text = asJsonObject(item).plain_text;
    return typeof text === "string" ? text : "";
  }).join("");
};

export const pageTitle = (page: JsonObject): string => {
  const properties = asJsonObject(page.properties);
  for (const value of Object.values(properties)) {
    const property = asJsonObject(value);
    if (property.type === "title") {
      const title = richText(property.title).trim();
      if (title) {return title;}
    }
  }
  return "";
};

export const titleOf = (page: JsonObject, lang: Lang = "ko"): string =>
  pageTitle(page) || (lang === "en" ? "Notion page" : "Notion 페이지");

export const blockText = (block: JsonObject): string => {
  const type = typeof block.type === "string" ? block.type : "";
  const content = asJsonObject(block[type]);
  if (type === "table_row") {
    const cells = Array.isArray(content.cells) ? content.cells : [];
    return cells.map((cell) => richText(cell).trim()).join(" | ").trim();
  }
  const text = richText(content.rich_text).trim();
  if (text) {return text;}
  return typeof content.title === "string" ? content.title.trim() : "";
};

const allowedNotionCall = (method: string, path: string): boolean => {
  if (method === "POST") {return path === "/search";}
  if (method !== "GET") {return false;}
  const at = path.indexOf("?");
  const pathname = at < 0 ? path : path.slice(0, at);
  if (at < 0 && PAGE_PATH.test(pathname)) {return true;}
  return BLOCKS_PATH.test(pathname);
};

const notionRequest = (
  ctx: Ctx,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> => {
  const headers = new Headers({
    authorization: "Bearer " + token,
    "notion-version": NOTION_VERSION,
    accept: "application/json",
  });
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  return outside(ctx.deps.fetch ?? fetch, "notion")(API + path, init);
};

/** K-07: the only Notion reads the connector may make, always GET. */
export const notionRead = async (ctx: Ctx, token: string, path: string, method = "GET"): Promise<Response> => {
  if (method !== "GET") {throw new Error("notion reads are GET only");}
  if (!allowedNotionCall(method, path)) {throw new Error("notion read path is not allowed");}
  return notionRequest(ctx, token, method, path);
};

export type NotionConnection = {
  access_ciphertext?: unknown;
  access_nonce?: unknown;
  refresh_ciphertext?: unknown;
  refresh_nonce?: unknown;
  needs_reauth?: unknown;
};

const CONNECTION_COLS = "encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, needs_reauth";

export const loadConnection = async (ctx: Ctx): Promise<NotionConnection | null> =>
  one(ctx.deps.query, `SELECT ${CONNECTION_COLS} FROM notion_connections WHERE user_id = $1`, [ctx.user.id]);

const markNeedsReauth = async (ctx: Ctx, accessCiphertext: unknown): Promise<void> => {
  await query(ctx.deps.query,
    "UPDATE notion_connections SET needs_reauth = true WHERE user_id = $1 AND access_ciphertext = decode($2, 'base64')",
    [ctx.user.id, accessCiphertext]);
};

/**
 * Every Notion read goes through here. A 401 refreshes the token once (Notion rotates both
 * tokens); a rejected refresh marks the connection for reconnect instead of retrying.
 */
export const notionFetch = async (
  ctx: Ctx,
  connection: NotionConnection,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> => {
  if (!allowedNotionCall(method, path)) {throw new Error("notion read path is not allowed");}
  if (needsReauth(connection.needs_reauth)) {throw reconnectRequired();}
  const key = await cipher(ctx);
  const token = await open(key, connection.access_ciphertext, connection.access_nonce, ctx.user.id, TOKEN_PURPOSE);
  const res = await notionRequest(ctx, token, method, path, body);
  if (res.status !== 401) {return res;}
  if (!connection.refresh_ciphertext || !connection.refresh_nonce) {
    await markNeedsReauth(ctx, connection.access_ciphertext);
    throw reconnectRequired();
  }
  const refresh = await open(key, connection.refresh_ciphertext, connection.refresh_nonce, ctx.user.id, TOKEN_PURPOSE);
  const basic = bytesToBase64(new TextEncoder().encode(`${ctx.env.NOTION_CLIENT_ID}:${ctx.env.NOTION_CLIENT_SECRET}`));
  let refreshed: Response;
  try {
    refreshed = await outside(ctx.deps.fetch ?? fetch, "tokenChange")(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: "Basic " + basic,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh }),
    });
  } catch {
    throw providerError();
  }
  if (refreshed.status === 400 || refreshed.status === 401) {
    const latest = await loadConnection(ctx);
    if (!latest) {throw new HttpError(403, "NOT_CONNECTED", "connect Notion first");}
    if (!needsReauth(latest.needs_reauth) && latest.access_ciphertext !== connection.access_ciphertext) {
      connection.access_ciphertext = latest.access_ciphertext;
      connection.access_nonce = latest.access_nonce;
      connection.refresh_ciphertext = latest.refresh_ciphertext;
      connection.refresh_nonce = latest.refresh_nonce;
      connection.needs_reauth = latest.needs_reauth;
      const retryToken = await open(key, connection.access_ciphertext, connection.access_nonce, ctx.user.id, TOKEN_PURPOSE);
      const retry = await notionRequest(ctx, retryToken, method, path, body);
      if (retry.status === 401) {throw reconnectRequired();}
      return retry;
    }
    await markNeedsReauth(ctx, connection.access_ciphertext);
    throw reconnectRequired();
  }
  if (!refreshed.ok) {throw providerError();}
  const payload = asJsonObject(await refreshed.json().catch(() => ({})));
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
  if (!accessToken || !refreshToken) {throw providerError();}
  const sealedAccess = await seal(key, accessToken, ctx.user.id, TOKEN_PURPOSE);
  const sealedRefresh = await seal(key, refreshToken, ctx.user.id, TOKEN_PURPOSE);
  const usedAccess = connection.access_ciphertext;
  await query(ctx.deps.query,
    `UPDATE notion_connections SET access_ciphertext = decode($2, 'base64'), access_nonce = decode($3, 'base64'),
       refresh_ciphertext = decode($4, 'base64'), refresh_nonce = decode($5, 'base64'), needs_reauth = false
     WHERE user_id = $1 AND access_ciphertext = decode($6, 'base64')`,
    [ctx.user.id, sealedAccess.ct, sealedAccess.nonce, sealedRefresh.ct, sealedRefresh.nonce, usedAccess]);
  connection.access_ciphertext = sealedAccess.ct;
  connection.access_nonce = sealedAccess.nonce;
  connection.refresh_ciphertext = sealedRefresh.ct;
  connection.refresh_nonce = sealedRefresh.nonce;
  connection.needs_reauth = false;
  return notionRequest(ctx, accessToken, method, path, body);
};
