import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, data, fieldError, noContent } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readCapped } from "../upload-body.ts";
import { dataKeyOf, openJson, sealJson, siteSessionAad } from "../vault/crypto.ts";
import { normalizeDomain, urlMatchesDomain } from "../vault/guards.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { isJsonObject } from "./recruiting-shared.ts";
import { LIST_LIMIT, inTransaction, kekOf } from "./vault-shared.ts";

const SESSION_BODY_MAX = 256 * 1024;
const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/i;

// ---------------------------------------------------------------- the app: sites

const googleOf = async (ctx: Ctx): Promise<{ connected: boolean; email: string | null }> => {
  const [integration, user] = await Promise.all([
    one(ctx.deps.query, "SELECT 1 AS present FROM google_integrations WHERE user_id = $1", [ctx.user.id]),
    one(ctx.deps.query, "SELECT email, provider FROM users WHERE id = $1", [ctx.user.id]),
  ]);
  const email = user && user.provider === "google" && typeof user.email === "string" && user.email ? user.email : null;
  return { connected: Boolean(integration), email: integration ? email : null };
};

const siteItem = (row: Row): JsonObject => ({
  domain: String(row.domain),
  name: String(row.name),
  method: String(row.method),
  connectedAt: ts(row.connected_at),
  lastLoginAt: ts(row.last_login_at),
});

const SITE_COLS = "domain, name, method, connected_at, last_login_at";

export const listSites = async (ctx: Ctx): Promise<Response> => {
  const [rows, google] = await Promise.all([
    query(ctx.deps.query, `SELECT ${SITE_COLS} FROM site_logins WHERE user_id = $1 ORDER BY connected_at DESC, domain LIMIT ${LIST_LIMIT}`, [ctx.user.id]),
    googleOf(ctx),
  ]);
  return data(200, { googleConnected: google.connected, googleEmail: google.email, items: rows.rows.map(siteItem) }, ctx.rid);
};

const siteDomain = (raw: string): string => {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw fieldError("domain", "must be a site domain"); }
  const domain = normalizeDomain(decoded);
  if (!domain) {throw fieldError("domain", "must be a site domain");}
  return domain;
};

/** Disconnect: the site's secrets, its stored cookies and its login go in one transaction. */
export const deleteSite = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = siteDomain(domainRaw);
  await inTransaction(ctx)(async (q) => {
    await query(q, "DELETE FROM vault_secrets WHERE user_id = $1 AND site_domain = $2", [ctx.user.id, domain]);
    await query(q, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
    await query(q, "DELETE FROM site_logins WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  });
  return noContent(ctx.rid);
};

// ---------------------------------------------------------------- the AI: a site's stored cookies (stage 2)

const badSite = (): HttpError => new HttpError(400, "BAD_SITE", "invalid site domain");
const sessionNotFound = (): HttpError => new HttpError(404, "SESSION_NOT_FOUND", "no stored session for this site");

const sessionDomain = (raw: string): string => {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw badSite(); }
  const domain = normalizeDomain(decoded);
  if (!domain) {throw badSite();}
  return domain;
};

const isGoogleHost = (host: string): boolean => GOOGLE_HOST.test(host) || host === "accounts.google.com";

// Cookie domains are case-insensitive and may carry a leading dot; a trailing dot is the same host.
const cookieHost = (raw: unknown): string | null => {
  if (typeof raw !== "string") {return null;}
  const host = raw.trim().replace(/^\.+/, "").replace(/\.$/, "").toLowerCase();
  return host || null;
};

const isSiteHost = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const sessionCookies = (raw: unknown, domain: string): Array<unknown> => {
  if (!Array.isArray(raw)) {throw fieldError("cookies", "must be an array");}
  return raw.filter((cookie) => {
    if (!isJsonObject(cookie)) {return false;}
    const host = cookieHost(cookie.domain);
    return host !== null && !isGoogleHost(host) && isSiteHost(host, domain);
  });
};

const sessionOrigins = (raw: unknown, domain: string): Array<unknown> => {
  if (raw === undefined || raw === null) {return [];}
  if (!Array.isArray(raw)) {throw fieldError("origins", "must be an array");}
  return raw.filter((entry) => isJsonObject(entry) && typeof entry.origin === "string" && urlMatchesDomain(entry.origin, domain));
};

const readSessionBody = async (request: Request): Promise<JsonObject> => {
  const raw = new TextDecoder().decode(await readCapped(request, SESSION_BODY_MAX));
  if (!raw) {throw new HttpError(400, "VALIDATION_ERROR", "request body required");}
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isJsonObject(parsed)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return parsed;
};

export const saveSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  if (isGoogleHost(domain)) {throw new HttpError(400, "GOOGLE_COOKIE_REFUSED", "a Google session is never stored");}
  const body = await readSessionBody(ctx.request);
  forbidExtra(body, ["cookies", "origins"]);
  const cookies = sessionCookies(body.cookies, domain);
  const origins = sessionOrigins(body.origins, domain);
  const login = await one(ctx.deps.query, "SELECT 1 AS ok FROM site_logins WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  if (!login) {throw new HttpError(409, "SITE_NOT_CONNECTED", "save the site login first");}
  await inTransaction(ctx)(async (q) => {
    const dataKey = await dataKeyOf(q, kekOf(ctx), ctx.user.id, true);
    if (!dataKey) {throw new HttpError(500, "INTERNAL", "internal error");}
    const sealed = await sealJson(dataKey.key, dataKey.version, siteSessionAad(ctx.user.id, domain), { cookies, origins });
    await query(q,
      `INSERT INTO site_sessions (user_id, domain, ciphertext, nonce, key_version, updated_at)
       VALUES ($1, $2, decode($3, 'base64'), decode($4, 'base64'), $5, $6::timestamptz)
       ON CONFLICT (user_id, domain) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, nonce = EXCLUDED.nonce,
         key_version = EXCLUDED.key_version, updated_at = EXCLUDED.updated_at`,
      [ctx.user.id, domain, sealed.ciphertext, sealed.nonce, sealed.keyVersion, ctx.now.toISOString()]);
  });
  return noContent(ctx.rid);
};

export const readSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  const row = await one(ctx.deps.query,
    "SELECT key_version, encode(ciphertext, 'base64') AS ciphertext, encode(nonce, 'base64') AS nonce FROM site_sessions WHERE user_id = $1 AND domain = $2",
    [ctx.user.id, domain]);
  if (!row) {throw sessionNotFound();}
  const dataKey = await dataKeyOf(ctx.deps.query, kekOf(ctx), ctx.user.id, false);
  if (!dataKey) {throw sessionNotFound();}
  const stored = await openJson(dataKey.key, siteSessionAad(ctx.user.id, domain), String(row.ciphertext), String(row.nonce));
  const res = data(200, {
    cookies: Array.isArray(stored.cookies) ? stored.cookies : [],
    origins: Array.isArray(stored.origins) ? stored.origins : [],
  }, ctx.rid);
  res.headers.set("cache-control", "no-store");
  return res;
};

export const deleteSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  await query(ctx.deps.query, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  return noContent(ctx.rid);
};
