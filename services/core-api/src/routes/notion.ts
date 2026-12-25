import { outside } from "../outside.ts";
import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { bytesToBase64, masterKey } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, noContent, pageBody, parseUuid, randomToken } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { deleteImportedSources, storeImportedSource } from "../imported-sources.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { revokeNotion } from "../oauth-revocations.ts";
import { pageOf, ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { langOf } from "./agenda.ts";
import { consentStatus, requireConnectionConsent, withdrawConnectionConsent } from "./connection-consents.ts";

const API = "https://api.notion.com/v1";
const AUTHORIZE_URL = API + "/oauth/authorize";
const TOKEN_URL = API + "/oauth/token";
const CALLBACK_PATH = "/api/v1/integrations/notion/callback";
const APP_REDIRECT = "push://integrations/notion/callback";
const NOTION_VERSION = "2022-06-28";
const MAX_TEXT = 1_000_000;
const MAX_PAGES = 100;
const MAX_BLOCK_REQUESTS = 40;
const MAX_BLOCK_DEPTH = 4;
const BLOCK_PAGE_SIZE = 100;
const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_PURPOSE = "NOTION";
const TOKEN_PURPOSE = "notion";
const PAGE_PATH = /^\/pages\/[0-9a-f-]{32,36}$/;
const BLOCKS_PATH = /^\/blocks\/[0-9a-f-]{32,36}\/children$/;
const PAGE_ID_PATTERN = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "notion is not enabled");
const notConfigured = (): HttpError => new HttpError(503, "NOT_CONFIGURED", "notion is not configured");
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const providerError = (): HttpError => new HttpError(502, "PROVIDER_ERROR", "provider token exchange failed");
const reconnectRequired = (): HttpError =>
  new HttpError(409, "NOTION_RECONNECT_REQUIRED", "notion connection was revoked or expired");

const switchedOn = (ctx: Ctx): boolean => ctx.env.NOTION_ENABLED === "true" || ctx.env.NOTION_ENABLED === "1";
// Disconnecting asks neither: a user can always remove a connection.
const enabled = (ctx: Ctx): boolean => switchedOn(ctx) && termsApply(ctx);
const configured = (ctx: Ctx): boolean =>
  Boolean(ctx.env.NOTION_CLIENT_ID && ctx.env.NOTION_CLIENT_SECRET && ctx.env.TOKEN_ENCRYPTION_KEY);
const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));
const needsReauth = (value: unknown): boolean => value === true || value === "t";

const normalizePageId = (value: string): string | null => {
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

const pageTitle = (page: JsonObject): string => {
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

const titleOf = (page: JsonObject): string => pageTitle(page) || "Notion 페이지";

const blockText = (block: JsonObject): string => {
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

type NotionConnection = {
  access_ciphertext?: unknown;
  access_nonce?: unknown;
  refresh_ciphertext?: unknown;
  refresh_nonce?: unknown;
  needs_reauth?: unknown;
};

type NotionSearch = {
  filter: { property: string; value: string };
  sort: { timestamp: string; direction: string };
  page_size: number;
  query?: string;
  start_cursor?: string;
};

const CONNECTION_COLS = "encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, needs_reauth";

const loadConnection = async (ctx: Ctx): Promise<NotionConnection | null> =>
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

const redirectToApp = (status: string, state: string, reason?: string): Response => {
  const params = reason
    ? new URLSearchParams({ status, reason, state })
    : new URLSearchParams({ status, state });
  return new Response(null, { status: 302, headers: { location: `${APP_REDIRECT}?${params.toString()}` } });
};

export const notionConnect = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  await cipher(ctx);
  await requireConnectionConsent(ctx, "notion");
  const state = randomToken();
  const callbackUrl = callbackOrigin(ctx, "notion") + CALLBACK_PATH;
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
  // Public, so there is no user to ask about: notionConnect, which made the state, asked.
  if (!switchedOn(ctx)) {throw featureOff();}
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
  if (ctx.url.searchParams.get("error") || !code) {
    return redirectToApp("error", state, "authorization_denied");
  }
  const userId = String(rec.user_id);
  const redirectUri = String(rec.redirect_uri);
  const basic = bytesToBase64(new TextEncoder().encode(`${ctx.env.NOTION_CLIENT_ID}:${ctx.env.NOTION_CLIENT_SECRET}`));
  let tokenRes: Response;
  try {
    tokenRes = await outside(ctx.deps.fetch ?? fetch, "tokenChange")(TOKEN_URL, {
      method: "POST",
      headers: {
        authorization: "Basic " + basic,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    });
  } catch {
    return redirectToApp("error", state, "exchange_failed");
  }
  if (!tokenRes.ok) {return redirectToApp("error", state, "exchange_failed");}
  const payload = asJsonObject(await tokenRes.json().catch(() => ({})));
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (!accessToken) {return redirectToApp("error", state, "exchange_failed");}
  const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
  const sealed = await seal(key, accessToken, userId, TOKEN_PURPOSE);
  const sealedRefresh = refreshToken ? await seal(key, refreshToken, userId, TOKEN_PURPOSE) : null;
  const workspaceId = typeof payload.workspace_id === "string" ? payload.workspace_id : null;
  const botId = typeof payload.bot_id === "string" ? payload.bot_id : null;
  await query(ctx.deps.query,
    `INSERT INTO notion_connections (user_id, workspace_id, notion_bot_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, needs_reauth, created_at)
     VALUES ($1,$2,$3,decode($4,'base64'),decode($5,'base64'),decode($6,'base64'),decode($7,'base64'),false,$8)
     ON CONFLICT (user_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id,
       notion_bot_id = EXCLUDED.notion_bot_id,
       access_ciphertext = EXCLUDED.access_ciphertext,
       access_nonce = EXCLUDED.access_nonce,
       refresh_ciphertext = EXCLUDED.refresh_ciphertext,
       refresh_nonce = EXCLUDED.refresh_nonce,
       needs_reauth = false`,
    [userId, workspaceId, botId, sealed.ct, sealed.nonce, sealedRefresh?.ct ?? null, sealedRefresh?.nonce ?? null, ts(ctx.now)]);
  await query(ctx.deps.query,
    "DELETE FROM oauth_revocations WHERE user_id = $1 AND provider = 'notion'", [userId]);
  return redirectToApp("connected", state);
};

type BlockBudget = { left: number };

const readBlockLines = async (
  ctx: Ctx,
  connection: NotionConnection,
  blockId: string,
  depth: number,
  budget: BlockBudget,
): Promise<Array<string>> => {
  const lines: Array<string> = [];
  let cursor: string | null = null;
  do {
    if (budget.left <= 0) {break;}
    budget.left -= 1;
    const path = `/blocks/${blockId}/children?page_size=${BLOCK_PAGE_SIZE}`
      + (cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : "");
    const res = await notionFetch(ctx, connection, "GET", path);
    if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
    const body = asJsonObject(await res.json().catch(() => ({})));
    const results = Array.isArray(body.results) ? body.results : [];
    for (const raw of results) {
      const block = asJsonObject(raw);
      const line = blockText(block);
      if (line) {lines.push(line);}
      const type = typeof block.type === "string" ? block.type : "";
      if (block.has_children === true && type !== "child_page" && type !== "child_database" && depth < MAX_BLOCK_DEPTH) {
        const childId = normalizePageId(String(block.id ?? ""));
        if (childId && budget.left > 0) {
          lines.push(...await readBlockLines(ctx, connection, childId, depth + 1, budget));
        }
      }
    }
    cursor = body.has_more === true && typeof body.next_cursor === "string" ? body.next_cursor : null;
  } while (cursor && budget.left > 0);
  return lines;
};

/** K-07: read only the blocks of the page the user chose, into RAG. */
export const importNotionPage = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const { values } = await strictBody(ctx.request, { pageId: { kind: "str", required: true } });
  const pageId = normalizePageId(String(values.pageId));
  if (!pageId) {throw fieldError("pageId", "must be a Notion page id");}
  const connection = await loadConnection(ctx);
  if (!connection) {throw new HttpError(403, "NOT_CONNECTED", "connect Notion first");}
  await requireConnectionConsent(ctx, "notion");
  const picked = await one(ctx.deps.query,
    "SELECT 1 FROM notion_page_selections WHERE user_id = $1 AND page_id = $2",
    [ctx.user.id, pageId]);
  if (!picked) {throw new HttpError(403, "PAGE_NOT_SELECTED", "pick this page in Notion settings first");}
  const pageRes = await notionFetch(ctx, connection, "GET", `/pages/${pageId}`);
  if (pageRes.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!pageRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
  const page = asJsonObject(await pageRes.json().catch(() => ({})));
  const budget: BlockBudget = { left: MAX_BLOCK_REQUESTS - 1 };
  const lines = await readBlockLines(ctx, connection, pageId, 1, budget);
  const text = lines.join("\n").slice(0, MAX_TEXT);
  const title = titleOf(page);
  const url = typeof page.url === "string" ? page.url : null;
  const work = async (q: Query): Promise<string> => {
    const sourceId = await storeImportedSource(q, {
      userId: ctx.user.id,
      provider: "NOTION",
      externalId: pageId,
      title,
      text,
      url,
      now: ctx.now,
    });
    // sources has no UPDATE trigger for ocr_text: drop the old index rows so ingest rebuilds them.
    await query(q, "DELETE FROM rag_nodes WHERE source_type = 'source' AND source_id = $1", [sourceId]);
    return sourceId;
  };
  const sourceId = await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  await enqueueIngest(ctx, { sourceId });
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
  await requireConnectionConsent(ctx, "notion");
};

export const notionStatus = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx) || !configured(ctx)) {
    return data(200, { enabled: false, connected: false, needsReauth: false, pageIds: [], ...await consentStatus(ctx, "notion") }, ctx.rid);
  }
  const connection = await loadConnection(ctx);
  const connected = connection !== null && !needsReauth(connection.needs_reauth);
  const reconnect = connection !== null && !connected;
  let pageIds: Array<string> = [];
  if (connected) {
    const selected = await query(ctx.deps.query,
      "SELECT page_id FROM notion_page_selections WHERE user_id = $1 ORDER BY page_id", [ctx.user.id]);
    pageIds = selected.rows
      .map((row) => normalizePageId(String(row.page_id)))
      .filter((pageId): pageId is string => pageId !== null)
      .sort();
  }
  return data(200, { enabled: true, connected, needsReauth: reconnect, pageIds, ...await consentStatus(ctx, "notion") }, ctx.rid);
};

export const notionSearch = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const q = (ctx.url.searchParams.get("q") ?? "").trim();
  if (q.length > 200) {throw fieldError("q", "must be at most 200 characters");}
  const rawCursor = ctx.url.searchParams.get("cursor");
  let cursor: string | null = null;
  if (rawCursor !== null) {
    if (!parseUuid(rawCursor)) {throw fieldError("cursor", "must be a UUID");}
    cursor = rawCursor;
  }
  const limitUrl = new URL(ctx.url);
  limitUrl.searchParams.delete("cursor");
  const { limit } = pageOf(limitUrl);
  const connection = await loadConnection(ctx);
  if (!connection) {throw new HttpError(403, "NOT_CONNECTED", "connect Notion first");}
  await requireConnectionConsent(ctx, "notion");
  const search: NotionSearch = {
    filter: { property: "object", value: "page" },
    sort: { timestamp: "last_edited_time", direction: "descending" },
    page_size: limit,
  };
  if (q) {search.query = q;}
  if (cursor) {search.start_cursor = cursor;}
  const res = await notionFetch(ctx, connection, "POST", "/search", search);
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not search Notion");}
  const body = asJsonObject(await res.json().catch(() => ({})));
  const results = (Array.isArray(body.results) ? body.results : []).map(asJsonObject);
  const pages = results.filter((page) => page.object === "page" && page.in_trash !== true);
  const [selections, sources] = await Promise.all([
    query(ctx.deps.query, "SELECT page_id FROM notion_page_selections WHERE user_id = $1", [ctx.user.id]),
    query(ctx.deps.query, "SELECT id, external_id FROM sources WHERE user_id = $1 AND origin = 'NOTION'", [ctx.user.id]),
  ]);
  const picked = new Set(selections.rows
    .map((row) => normalizePageId(String(row.page_id)))
    .filter((pageId): pageId is string => pageId !== null));
  const sourceIds = new Map<string, string>();
  for (const row of sources.rows) {
    const id = normalizePageId(String(row.external_id));
    if (id) {sourceIds.set(id, String(row.id));}
  }
  const lang = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  const items = pages.flatMap((page) => {
    const id = normalizePageId(String(page.id ?? ""));
    if (!id) {return [];}
    const rawTitle = pageTitle(page);
    const untitled = rawTitle === "";
    return [{
      id,
      title: untitled ? (lang === "en" ? "Untitled" : "제목 없음") : rawTitle,
      untitled,
      url: typeof page.url === "string" ? page.url : null,
      lastEditedAt: ts(page.last_edited_time) ?? "",
      picked: picked.has(id),
      sourceId: sourceIds.get(id) ?? null,
    }];
  });
  const hasMore = body.has_more === true;
  const nextCursor = hasMore && typeof body.next_cursor === "string" ? body.next_cursor : null;
  return pageBody(items, nextCursor, hasMore, ctx.rid);
};

export const notionPages = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  await notionConnection(ctx);
  const selected = await query(ctx.deps.query,
    `SELECT p.page_id, s.file_name FROM notion_page_selections p
     LEFT JOIN sources s ON s.user_id = p.user_id AND s.origin = 'NOTION' AND s.external_id = p.page_id
     WHERE p.user_id = $1 ORDER BY p.page_id`, [ctx.user.id]);
  const pages = selected.rows.flatMap((row) => {
    const id = normalizePageId(String(row.page_id));
    return id ? [{ id, title: String(row.file_name ?? "") }] : [];
  });
  return data(200, { pageIds: pages.map((page) => page.id).sort(), pages }, ctx.rid);
};

export const putNotionPages = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const { values } = await strictBody(ctx.request, { pageIds: { kind: "str[]", required: true } });
  const raw = values.pageIds;
  if (!Array.isArray(raw) || !raw.every((pageId): pageId is string => typeof pageId === "string")) {
    throw fieldError("pageIds", "must be a list of Notion page ids");
  }
  if (raw.length > MAX_PAGES) {throw fieldError("pageIds", "at most 100 pages");}
  const pageIds = raw.map((pageId) => normalizePageId(pageId));
  if (pageIds.some((pageId) => pageId === null)) {
    throw fieldError("pageIds", "must be a Notion page id");
  }
  await notionConnection(ctx);
  const unique = [...new Set(pageIds.filter((pageId): pageId is string => pageId !== null))].sort();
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

export const deleteNotionPage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const pageId = normalizePageId(idRaw);
  if (!pageId) {throw fieldError("pageId", "must be a Notion page id");}
  const work = async (q: Query): Promise<void> => {
    await query(q, "DELETE FROM sources WHERE user_id = $1 AND origin = 'NOTION' AND external_id = $2", [ctx.user.id, pageId]);
    await query(q, "DELETE FROM notion_page_selections WHERE user_id = $1 AND page_id = $2", [ctx.user.id, pageId]);
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "notion.page_removed",
    trigger: "user",
    step: "deleteNotionPage",
    actor: { kind: "user", userId: ctx.user.id },
    args: { pageId },
  });
  return noContent(ctx.rid);
};

export const disconnectNotion = async (ctx: Ctx): Promise<Response> => {
  // No flag check: a user can always remove a connection and the data it imported.
  const connection = await one(ctx.deps.query,
    "SELECT encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce FROM notion_connections WHERE user_id = $1",
    [ctx.user.id]);
  const revocationId = crypto.randomUUID();
  const work = async (q: Query): Promise<number> => {
    if (connection) {
      await query(q,
        "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at) VALUES ($1,$2,'notion',decode($3,'base64'),decode($4,'base64'),0,$5,$6)",
        [revocationId, ctx.user.id, String(connection.access_ciphertext), String(connection.access_nonce), addMs(ctx, 3_600_000), ts(ctx.now)]);
    }
    const deleted = await deleteImportedSources(q, ctx.user.id, "NOTION");
    await query(q, "DELETE FROM notion_page_selections WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM notion_connections WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(q, ctx.user.id, "notion", ctx.now);
    return deleted;
  };
  const deleted = await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  if (connection && ctx.env.TOKEN_ENCRYPTION_KEY && ctx.env.NOTION_CLIENT_ID && ctx.env.NOTION_CLIENT_SECRET) {
    let token: string | null;
    try {
      const key = await masterKey(ctx.env.TOKEN_ENCRYPTION_KEY);
      token = await open(key, connection.access_ciphertext, connection.access_nonce, ctx.user.id, TOKEN_PURPOSE);
    } catch {
      token = null;
    }
    if (token !== null && await revokeNotion(
      ctx.deps.fetch ?? fetch,
      ctx.env.NOTION_CLIENT_ID,
      ctx.env.NOTION_CLIENT_SECRET,
      token,
    )) {
      await query(ctx.deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [revocationId]);
    }
  }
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
  if (path === "/api/v1/integrations/notion" && ctx.request.method === "GET") {
    return notionStatus(ctx);
  }
  if (path === "/api/v1/integrations/notion/search" && ctx.request.method === "GET") {
    return notionSearch(ctx);
  }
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
  const page = path.match(/^\/api\/v1\/integrations\/notion\/pages\/([^/]+)$/);
  if (page && ctx.request.method === "DELETE") {return deleteNotionPage(ctx, page[1]);}
  if (path === "/api/v1/integrations/notion" && ctx.request.method === "DELETE") {
    return disconnectNotion(ctx);
  }
  return null;
};
