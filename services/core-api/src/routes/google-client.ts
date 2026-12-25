import { outside } from "../outside.ts";
import { masterKey } from "../crypto.ts";
import { one, query } from "../db.ts";
import { InvalidGrant, tokenRequest } from "../google-oauth.ts";
import type { Tokens } from "../google-oauth.ts";
import type { QueryResult } from "../db.ts";
import { HttpError, withTrace } from "../http.ts";
import { ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { open, seal } from "../token-seal.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { requireConnectionConsent } from "./connection-consents.ts";

export const PURPOSE = "google";
export const SCOPE_GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
export const SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";
const GI_COLS = "user_id, encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, scopes, token_expires_at, gmail_history_id, calendar_sync_token, last_synced_at, needs_reauth, created_at, updated_at";

export type Row = QueryResult["rows"][number];
export type NewIntegration = {
  access_ciphertext: string; access_nonce: string; refresh_ciphertext: string | null; refresh_nonce: string | null; scopes: Array<string>;
  token_expires_at: string | null; gmail_history_id: string | null; calendar_sync_token: string | null; last_synced_at: string | null;
  needs_reauth?: boolean;
  created_at: string | null; updated_at: string | null;
};
export type Integration = Row & { scopes: Array<string> };

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
export const objectOf = (value: unknown): Row => (isRow(value) ? value : {});
export const rowList = (value: unknown): Array<Row> => (Array.isArray(value) ? value.filter(isRow) : []);
const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
export const providerError = (message: string): HttpError => new HttpError(502, "PROVIDER_ERROR", message);
export const integrationRequired = (): HttpError => new HttpError(409, "INTEGRATION_REQUIRED", "google account is not connected");
export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

export const configured = (ctx: Ctx): boolean => Boolean(ctx.env.GOOGLE_CLIENT_ID && ctx.env.GOOGLE_CLIENT_SECRET);
// Off unless the environment turns it on: production waits for the privacy policy that covers it.
export const connectable = (ctx: Ctx): boolean => configured(ctx) && ctx.env.GOOGLE_CALENDAR_ENABLED === "true" && termsApply(ctx);
// Turn on only after the agreement text and the privacy policy name Gmail again.
export const gmailBeta = (ctx: Ctx): boolean => ctx.env.GOOGLE_GMAIL_BETA_ENABLED === "true";
export const http = (ctx: Ctx): typeof fetch => withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "google"));
export const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

export const routerCheck = (ctx: Ctx): void => {
  if (!configured(ctx)) {throw notConfigured("google integration is not configured");}
};

export const loadIntegration = async (ctx: Ctx): Promise<Integration | null> => {
  const row = await one(ctx.deps.query, `SELECT ${GI_COLS} FROM google_integrations WHERE user_id = $1`, [ctx.user.id]);
  if (!row) {return null;}
  return { ...row, scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [] };
};

export const putIntegration = async (ctx: Ctx, gi: Row): Promise<void> => {
  await query(ctx.deps.query,
    "INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, scopes, token_expires_at, gmail_history_id, calendar_sync_token, last_synced_at, created_at, updated_at, needs_reauth) VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), decode($4, 'base64'), decode($5, 'base64'), $6::jsonb, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (user_id) DO UPDATE SET access_ciphertext = decode($2, 'base64'), access_nonce = decode($3, 'base64'), refresh_ciphertext = decode($4, 'base64'), refresh_nonce = decode($5, 'base64'), scopes = $6::jsonb, token_expires_at = $7, gmail_history_id = $8, calendar_sync_token = $9, last_synced_at = $10, updated_at = $12, needs_reauth = EXCLUDED.needs_reauth",
    [ctx.user.id, gi.access_ciphertext, gi.access_nonce, gi.refresh_ciphertext ?? null, gi.refresh_nonce ?? null,
      JSON.stringify(gi.scopes ?? []), (gi.token_expires_at === null || gi.token_expires_at === undefined) ? null : ts(gi.token_expires_at), gi.gmail_history_id ?? null,
      gi.calendar_sync_token ?? null, (gi.last_synced_at === null || gi.last_synced_at === undefined) ? null : ts(gi.last_synced_at), ts(gi.created_at), ts(gi.updated_at), gi.needs_reauth === true]);
};


export const requireConnection = async (ctx: Ctx): Promise<Integration> => {
  const gi = await loadIntegration(ctx);
  if (!gi) {throw integrationRequired();}
  await requireConnectionConsent(ctx, "calendar");
  return gi;
};

export const accessTokenFor = async (ctx: Ctx, gi: Integration): Promise<{ token: string; refreshed: boolean }> => {
  const key = await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY || ""));
  const token = await open(key, gi.access_ciphertext, gi.access_nonce, ctx.user.id, PURPOSE);
  const expires = (gi.token_expires_at === null || gi.token_expires_at === undefined) ? null : Date.parse(String(ts(gi.token_expires_at)));
  if (expires === null || ctx.now.getTime() <= expires - 60_000 || !gi.refresh_ciphertext) {return { token, refreshed: false };}
  const refresh = await open(key, gi.refresh_ciphertext, gi.refresh_nonce, ctx.user.id, PURPOSE);
  let fresh: Tokens;
  try {
    fresh = await tokenRequest(ctx, {
      client_id: String(ctx.env.GOOGLE_CLIENT_ID), client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
      refresh_token: refresh, grant_type: "refresh_token",
    });
  } catch (error) {
    if (!(error instanceof InvalidGrant)) {throw error;}
    gi.needs_reauth = true;
    await query(ctx.deps.query, "UPDATE google_integrations SET needs_reauth = true, updated_at = $2 WHERE user_id = $1", [ctx.user.id, ts(ctx.now)]);
    throw new HttpError(409, "NEEDS_REAUTH", "google authorization expired");
  }
  gi.needs_reauth = false;
  const sealed = await seal(key, fresh.accessToken, ctx.user.id, PURPOSE);
  gi.access_ciphertext = sealed.ct;
  gi.access_nonce = sealed.nonce;
  if (fresh.expiresIn > 0) {gi.token_expires_at = addMs(ctx, fresh.expiresIn * 1000);}
  await putIntegration(ctx, gi);
  return { token: fresh.accessToken, refreshed: true };
};

/** Calendar webhook/watch setup needs the same user token the sync uses. */
export const googleAccessToken = async (ctx: Ctx): Promise<string> => {
  routerCheck(ctx);
  const gi = await requireConnection(ctx);
  return (await accessTokenFor(ctx, gi)).token;
};

export const getJson = async (ctx: Ctx, token: string, url: string): Promise<{ status: number; body: Row }> => {
  const res = await http(ctx)(url, { headers: { authorization: "Bearer " + token } });
  return { status: res.status, body: objectOf(await res.json().catch(() => ({}))) };
};
