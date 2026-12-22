import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { bytesToBase64 } from "../crypto.ts";
import { one, query } from "../db.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, noContent, randomToken } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { deleteImportedSources, storeImportedSource } from "../imported-sources.ts";
import { ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import type { Ctx } from "../types.ts";

const API = "https://api.notion.com/v1";
const AUTHORIZE_URL = API + "/oauth/authorize";
const TOKEN_URL = API + "/oauth/token";
const CALLBACK_PATH = "/api/v1/integrations/notion/callback";
const APP_REDIRECT = "push://integrations/notion/callback";
const NOTION_VERSION = "2022-06-28";
const MAX_TEXT = 1_000_000;
const MAX_PAGES = 100;
const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_PURPOSE = "NOTION";
const TOKEN_PURPOSE = "notion";
const PAGE_PATH = /^\/pages\/[0-9a-f-]{32,36}$/;
const BLOCKS_PATH = /^\/blocks\/[0-9a-f-]{32,36}\/children$/;
const PAGE_ID = /^[0-9a-f-]{32,36}$/;

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "notion is not enabled");
const notConfigured = (): HttpError => new HttpError(503, "NOT_CONFIGURED", "notion is not configured");
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const providerError = (): HttpError => new HttpError(502, "PROVIDER_ERROR", "provider token exchange failed");

const enabled = (ctx: Ctx): boolean => ctx.env.NOTION_ENABLED === "true" || ctx.env.NOTION_ENABLED === "1";
const configured = (ctx: Ctx): boolean =>
  Boolean(ctx.env.NOTION_CLIENT_ID && ctx.env.NOTION_CLIENT_SECRET && ctx.env.TOKEN_ENCRYPTION_KEY);
const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

const richText = (value: unknown): string => {
  if (!Array.isArray(value)) {return "";}
  return value.map((item) => {
    const text = asJsonObject(item).plain_text;
    return typeof text === "string" ? text : "";
  }).join("");
};

const titleOf = (page: JsonObject): string => {
  const properties = asJsonObject(page.properties);
  for (const value of Object.values(properties)) {
    const property = asJsonObject(value);
    if (property.type === "title") {
      const title = richText(property.title).trim();
      if (title) {return title;}
    }
  }
  return "Notion 페이지";
};

const blockText = (block: JsonObject): string => {
  const type = typeof block.type === "string" ? block.type : "";
  const content = asJsonObject(block[type]);
  const text = richText(content.rich_text).trim();
  if (text) {return text;}
  return typeof content.title === "string" ? content.title.trim() : "";
};

/** K-07: the only Notion reads the connector may make, always GET. */
export const notionRead = async (ctx: Ctx, token: string, path: string, method = "GET"): Promise<Response> => {
  if (method !== "GET") {throw new Error("notion reads are GET only");}
  if (!PAGE_PATH.test(path) && !BLOCKS_PATH.test(path)) {throw new Error("notion read path is not allowed");}
  return (ctx.deps.fetch ?? fetch)(API + path, {
    method: "GET",
    headers: {
      authorization: "Bearer " + token,
      "notion-version": NOTION_VERSION,
      accept: "application/json",
    },
  });
};

const redirectToApp = (status: string, state: string): Response => {
  const params = new URLSearchParams({ status, state });
  return new Response(null, { status: 302, headers: { location: `${APP_REDIRECT}?${params.toString()}` } });
};

export const notionConnect = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  await cipher(ctx);
  const state = randomToken();
  const callbackUrl = callbackOrigin(ctx) + CALLBACK_PATH;
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1,'notion','',$2,'',$3,$4,$5,'NOTION')",
    [state, callbackUrl, expiresAt, ts(ctx.now), ctx.user.id]);
  const params = new URLSearchParams({
    client_id: String(ctx.env.NOTION_CLIENT_ID),
    response_type: "code",
    owner: "user",
    redirect_uri: callbackUrl,
    state,
  });
  return data(200, { authorizationUrl: `${AUTHORIZE_URL}?${params.toString()}`, state, expiresAt }, ctx.rid);
};

export const notionCallback = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  const key = await cipher(ctx);
  const state = ctx.url.searchParams.get("state") || "";
  const code = ctx.url.searchParams.get("code") || "";
  // One statement consumes the state, so two callbacks racing on it cannot both pass.
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose", [state]);
  if (!rec) {throw unauthenticated("invalid state");}
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at))) || rec.purpose !== STATE_PURPOSE || rec.user_id === null || rec.user_id === undefined) {
    throw unauthenticated("state expired");
  }
  if (!code) {throw unauthenticated("invalid code");}
  const userId = String(rec.user_id);
  const redirectUri = String(rec.redirect_uri);
  const basic = bytesToBase64(new TextEncoder().encode(`${ctx.env.NOTION_CLIENT_ID}:${ctx.env.NOTION_CLIENT_SECRET}`));
  const tokenRes = await (ctx.deps.fetch ?? fetch)(TOKEN_URL, {
    method: "POST",
    headers: {
      authorization: "Basic " + basic,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
  });
  if (!tokenRes.ok) {throw providerError();}
  const payload = asJsonObject(await tokenRes.json().catch(() => ({})));
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (!accessToken) {throw providerError();}
  const sealed = await seal(key, accessToken, userId, TOKEN_PURPOSE);
  const workspaceId = typeof payload.workspace_id === "string" ? payload.workspace_id : null;
  const botId = typeof payload.bot_id === "string" ? payload.bot_id : null;
  await query(ctx.deps.query,
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, created_at)
     VALUES ($1,$2,$3,decode($4,'base64'),decode($5,'base64'),$6)
     ON CONFLICT (user_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id,
       notion_bot_id = EXCLUDED.notion_bot_id,
       access_ciphertext = EXCLUDED.access_ciphertext,
       access_nonce = EXCLUDED.access_nonce`,
    [userId, workspaceId, botId, sealed.ct, sealed.nonce, ts(ctx.now)]);
  return redirectToApp("connected", state);
};

/** K-07: read only the blocks of the page the user chose, into RAG. */
export const importNotionPage = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const { values } = await strictBody(ctx.request, { pageId: { kind: "str", required: true } });
  const pageId = String(values.pageId).trim();
  if (!PAGE_ID.test(pageId)) {throw fieldError("pageId", "must be a Notion page id");}
  const connection = await one(ctx.deps.query,
    "SELECT encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce FROM notion_connections WHERE user_id = $1",
    [ctx.user.id]);
  if (!connection) {throw new HttpError(403, "NOT_CONNECTED", "connect Notion first");}
  const picked = await one(ctx.deps.query,
    "SELECT 1 FROM notion_page_selections WHERE user_id = $1 AND page_id = $2",
    [ctx.user.id, pageId]);
  if (!picked) {throw new HttpError(403, "PAGE_NOT_SELECTED", "pick this page in Notion settings first");}
  const key = await cipher(ctx);
  const token = await open(key, connection.access_ciphertext, connection.access_nonce, ctx.user.id, TOKEN_PURPOSE);
  const pageRes = await notionRead(ctx, token, `/pages/${pageId}`);
  if (pageRes.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!pageRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
  const page = asJsonObject(await pageRes.json().catch(() => ({})));
  const blocksRes = await notionRead(ctx, token, `/blocks/${pageId}/children`);
  if (!blocksRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
  const blocks = asJsonObject(await blocksRes.json().catch(() => ({}))).results;
  const lines: Array<string> = [];
  for (const raw of Array.isArray(blocks) ? blocks : []) {
    const line = blockText(asJsonObject(raw));
    if (line) {lines.push(line);}
  }
  const text = lines.join("\n").slice(0, MAX_TEXT);
  const title = titleOf(page);
  const url = typeof page.url === "string" ? page.url : null;
  const sourceId = await storeImportedSource(ctx.deps.query, {
    userId: ctx.user.id,
    provider: "NOTION",
    externalId: pageId,
    title,
    text,
    url,
    now: ctx.now,
  });
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "notion.imported",
    trigger: "bot_turn",
    step: "importNotionPage",
    actor: { kind: "bot_turn", userId: ctx.user.id },
    targetId: sourceId,
    args: { pageId },
  });
  return data(200, { sourceId, title, text: text.slice(0, 20_000) }, ctx.rid);
};

const notionConnection = async (ctx: Ctx): Promise<void> => {
  const connection = await one(ctx.deps.query, "SELECT 1 FROM notion_connections WHERE user_id = $1", [ctx.user.id]);
  if (!connection) {throw new HttpError(403, "NOT_CONNECTED", "connect Notion first");}
};

export const notionPages = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  await notionConnection(ctx);
  const selected = await query(ctx.deps.query,
    "SELECT page_id FROM notion_page_selections WHERE user_id = $1 ORDER BY page_id", [ctx.user.id]);
  return data(200, { pageIds: selected.rows.map((row) => String(row.page_id)) }, ctx.rid);
};

export const putNotionPages = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const { values } = await strictBody(ctx.request, { pageIds: { kind: "str[]", required: true } });
  const raw = values.pageIds;
  if (!Array.isArray(raw) || !raw.every((pageId): pageId is string => typeof pageId === "string")) {
    throw fieldError("pageIds", "must be a list of Notion page ids");
  }
  const pageIds = raw;
  if (pageIds.length > MAX_PAGES) {throw fieldError("pageIds", "at most 100 pages");}
  for (const pageId of pageIds) {
    if (!PAGE_ID.test(pageId)) {throw fieldError("pageIds", "must be a Notion page id");}
  }
  await notionConnection(ctx);
  const unique = [...new Set(pageIds)].sort();
  const work = async (q: Query): Promise<void> => {
    await query(q, "DELETE FROM notion_page_selections WHERE user_id = $1", [ctx.user.id]);
    for (const pageId of unique) {
      await query(q,
        "INSERT INTO notion_page_selections (user_id, page_id, created_at) VALUES ($1,$2,$3)",
        [ctx.user.id, pageId, ts(ctx.now)]);
    }
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  return data(200, { pageIds: unique }, ctx.rid);
};

export const disconnectNotion = async (ctx: Ctx): Promise<Response> => {
  // No flag check: a user can always remove a connection and the data it imported.
  const work = async (q: Query): Promise<number> => {
    const deleted = await deleteImportedSources(q, ctx.user.id, "NOTION");
    await query(q, "DELETE FROM notion_page_selections WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM notion_connections WHERE user_id = $1", [ctx.user.id]);
    return deleted;
  };
  const deleted = await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "notion.disconnected",
    trigger: "user",
    step: "disconnectNotion",
    actor: { kind: "user", userId: ctx.user.id },
    args: { deleted },
  });
  return noContent(ctx.rid);
};

export const isNotionCallback = (method: string, path: string): boolean =>
  method === "GET" && path === CALLBACK_PATH;

export const dispatchNotion = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/integrations/notion/connect" && ctx.request.method === "GET") {
    return notionConnect(ctx);
  }
  if (isNotionCallback(ctx.request.method, path)) {return notionCallback(ctx);}
  if (path === "/api/v1/integrations/notion/import" && ctx.request.method === "POST") {
    return importNotionPage(ctx);
  }
  if (path === "/api/v1/integrations/notion/pages" && ctx.request.method === "GET") {
    return notionPages(ctx);
  }
  if (path === "/api/v1/integrations/notion/pages" && ctx.request.method === "PUT") {
    return putNotionPages(ctx);
  }
  if (path === "/api/v1/integrations/notion" && ctx.request.method === "DELETE") {
    return disconnectNotion(ctx);
  }
  return null;
};
