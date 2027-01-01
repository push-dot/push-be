import { strictBody } from "../body.ts";
import { masterKey, verifyPkce } from "../crypto.ts";
import { one, query } from "../db.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { endOlderGoogle, revokeGoogle } from "../oauth-revocations.ts";
import { tokenRequest } from "../google-oauth.ts";
import type { Tokens } from "../google-oauth.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, noContent, randomToken } from "../http.ts";
import { ts } from "../page.ts";
import { pyJson } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import type { Ctx } from "../types.ts";
import { consentStatus, requireConnectionConsent, withdrawConnectionConsent } from "./connection-consents.ts";
import { gmailBeta, connectable, SCOPE_GMAIL, SCOPE_CALENDAR, loadIntegration, routerCheck, addMs, PURPOSE, objectOf, putIntegration, http } from "./google-client.ts";
import type { Integration, Row, NewIntegration } from "./google-client.ts";
import { stopCalendarWatches } from "./google-calendar.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const APP_CALLBACK = "push://integrations/google/callback";
const WEB_CALLBACK = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/integrations\/google\/callback$/;
const STATE_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const appRedirect = (base: string, params: Record<string, string>, rid: string): Response =>
  new Response(null, { status: 302, headers: { location: `${base}?${new URLSearchParams(params)}`, "x-request-id": rid } });

const statusOf = (ctx: Ctx, gi: Integration | null) => {
  const beta = gmailBeta(ctx);
  if (!gi) {
    return { enabled: connectable(ctx), connected: false, scopes: [], gmailStatus: beta ? "DISCONNECTED" : "DISABLED", calendarStatus: "DISCONNECTED", lastSyncedAt: null };
  }
  const needsReauth = gi.needs_reauth === true || gi.needs_reauth === "t";
  if (needsReauth) {
    return {
      enabled: connectable(ctx),
      connected: false,
      scopes: gi.scopes,
      gmailStatus: "NEEDS_REAUTH",
      calendarStatus: "NEEDS_REAUTH",
      needsReauth: true,
      lastSyncedAt: ts(gi.last_synced_at),
    };
  }
  return {
    enabled: connectable(ctx),
    connected: true,
    scopes: gi.scopes,
    gmailStatus: beta ? (gi.scopes.includes(SCOPE_GMAIL) ? "CONNECTED" : "DISCONNECTED") : "DISABLED",
    calendarStatus: gi.scopes.includes(SCOPE_CALENDAR) ? "CONNECTED" : "DISCONNECTED",
    lastSyncedAt: ts(gi.last_synced_at),
  };
};

// Routes.

/** OFF: never asked for, or switched off. ENDED: there was a channel; it ran out or Google refused to renew it. */
const changeNotice = async (ctx: Ctx): Promise<"OFF" | "ON" | "ENDED"> => {
  if (ctx.env.GOOGLE_CALENDAR_WATCH_ENABLED !== "true" || !connectable(ctx)) {return "OFF";}
  const row = await one(ctx.deps.query,
    `SELECT max(COALESCE(expires_at, created_at + interval '7 days')) > $2::timestamptz AS live
       FROM google_calendar_channels WHERE user_id = $1`, [ctx.user.id, ctx.now.toISOString()]);
  if (row?.live === null || row?.live === undefined) {return "OFF";}
  return row.live === true || row.live === "t" ? "ON" : "ENDED";
};

export const googleStatus = async (ctx: Ctx): Promise<Response> => {
  const [integration, notice, consent] = await Promise.all([loadIntegration(ctx), changeNotice(ctx), consentStatus(ctx, "calendar")]);
  return data(200, { ...statusOf(ctx, integration), changeNotice: notice, ...consent }, ctx.rid);
};

export const googleConnect = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    codeChallenge: { kind: "str", required: true },
    codeChallengeMethod: { kind: "str", required: true },
    redirectUri: { kind: "str", required: true },
  });
  routerCheck(ctx);
  if (!connectable(ctx)) {throw new HttpError(403, "FEATURE_DISABLED", "google calendar is not enabled");}
  await cipher(ctx);
  if (values.codeChallengeMethod !== "S256") {throw fieldError("codeChallengeMethod", "must be S256");}
  if (!values.codeChallenge) {throw fieldError("codeChallenge", "required");}
  const redirectUri = String(values.redirectUri);
  if (redirectUri !== APP_CALLBACK && !WEB_CALLBACK.test(redirectUri)) {throw fieldError("redirectUri", "not allowed");}
  await requireConnectionConsent(ctx, "calendar");
  const state = randomToken();
  const callbackUrl = callbackOrigin(ctx, "google") + "/api/v1/integrations/google/callback";
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1,'google',$2,$3,$4,$5,$6,$7,'GOOGLE')",
    [state, values.codeChallenge, callbackUrl, redirectUri, expiresAt, ts(ctx.now), ctx.user.id]);
  const params = new URLSearchParams({
    client_id: String(ctx.env.GOOGLE_CLIENT_ID), redirect_uri: callbackUrl, response_type: "code", state,
    // D5: Gmail is asked for only while its beta flag is on (off in production until Google verification).
    scope: gmailBeta(ctx) ? SCOPE_GMAIL + " " + SCOPE_CALENDAR : SCOPE_CALENDAR, access_type: "offline", prompt: "consent",
  });
  return data(200, { authorizationUrl: AUTH_URL + "?" + params.toString(), state, expiresAt }, ctx.rid);
};

export const googleCallback = async (ctx: Ctx): Promise<Response> => {
  routerCheck(ctx);
  const key = await cipher(ctx);
  const state = ctx.url.searchParams.get("state") || "";
  const code = ctx.url.searchParams.get("code") || "";
  // One statement consumes the state, so two callbacks racing on it cannot both pass.
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose", [state]);
  if (!rec) {throw unauthenticated("invalid state");}
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at))) || rec.purpose !== "GOOGLE" || (rec.user_id === null || rec.user_id === undefined)) {
    throw unauthenticated("state expired");
  }
  const appCallback = rec.final_uri ? String(rec.final_uri) : APP_CALLBACK;
  if (ctx.url.searchParams.get("error") || !code) {
    return appRedirect(appCallback, { status: "error", reason: "authorization_denied", state }, ctx.rid);
  }
  const userId = String(rec.user_id);
  let tokens: Tokens;
  try {
    tokens = await tokenRequest(ctx, {
      client_id: String(ctx.env.GOOGLE_CLIENT_ID), client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
      code, redirect_uri: String(rec.redirect_uri), grant_type: "authorization_code",
    });
  } catch {
    return appRedirect(appCallback, { status: "error", reason: "exchange_failed", state }, ctx.rid);
  }
  const payload = pyJson({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, scope: tokens.scope, expiresIn: tokens.expiresIn });
  const sealed = await seal(key, payload, userId, PURPOSE);
  const integrationCode = randomToken();
  await query(ctx.deps.query,
    "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at, used_at, created_at) VALUES ($1,$2,$3,$4::jsonb,$5,NULL,$6)",
    [integrationCode, userId, rec.code_challenge, JSON.stringify({ ciphertext: sealed.ct, nonce: sealed.nonce }), addMs(ctx, CODE_TTL_MS), ts(ctx.now)]);
  return appRedirect(appCallback, { code: integrationCode, state }, ctx.rid);
};

export const googleComplete = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    integrationCode: { kind: "str", required: true },
    codeVerifier: { kind: "str", required: true },
  });
  routerCheck(ctx);
  const key = await cipher(ctx);
  const code = String(values.integrationCode);
  const rec = await one(ctx.deps.query,
    "SELECT code, user_id, code_challenge, payload, expires_at, used_at FROM integration_codes WHERE code = $1", [code]);
  if (!rec) {throw unauthenticated("invalid code");}
  if ((rec.used_at !== null && rec.used_at !== undefined) || ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))) {throw unauthenticated("code expired or already used");}
  if (String(rec.user_id) !== ctx.user.id) {throw unauthenticated("code belongs to a different account");}
  const verifier = String(values.codeVerifier);
  if (!verifier || !(await verifyPkce(verifier, String(rec.code_challenge)))) {throw unauthenticated("pkce verification failed");}
  let payload: Row;
  try {
    const bundle = objectOf(rec.payload);
    payload = objectOf(JSON.parse(await open(key, bundle.ciphertext, bundle.nonce, ctx.user.id, PURPOSE)));
  } catch {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
  const now = ts(ctx.now);
  const access = await seal(key, String(payload.accessToken), ctx.user.id, PURPOSE);
  const gi: NewIntegration = {
    access_ciphertext: access.ct, access_nonce: access.nonce, refresh_ciphertext: null, refresh_nonce: null,
    scopes: String(payload.scope ?? "").split(/\s+/).filter(Boolean), token_expires_at: null,
    gmail_history_id: null, calendar_sync_token: null, last_synced_at: null, created_at: now, updated_at: now,
  };
  if (payload.expiresIn) {gi.token_expires_at = addMs(ctx, Number(payload.expiresIn) * 1000);}
  if (payload.refreshToken) {
    const refresh = await seal(key, String(payload.refreshToken), ctx.user.id, PURPOSE);
    gi.refresh_ciphertext = refresh.ct;
    gi.refresh_nonce = refresh.nonce;
  }
  const marked = await query(ctx.deps.query, "UPDATE integration_codes SET used_at = $2, payload = '{}'::jsonb WHERE code = $1 AND used_at IS NULL", [code, now]);
  if (!marked.rowCount) {throw unauthenticated("code expired or already used");}
  await putIntegration(ctx, gi);
  // The new connection may be another account; the next sync names it.
  await query(ctx.deps.query, "UPDATE google_integrations SET calendar_name = NULL WHERE user_id = $1", [ctx.user.id]);
  return googleStatus(ctx);
};

export const googleDisconnect = async (ctx: Ctx): Promise<Response> => {
  const gi = await loadIntegration(ctx);
  if (!gi) {
    await query(ctx.deps.query, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(ctx.deps.query, ctx.user.id, "calendar", ctx.now);
    return noContent(ctx.rid);
  }
  const sealed = gi.refresh_ciphertext && gi.refresh_nonce
    ? { ct: String(gi.refresh_ciphertext), nonce: String(gi.refresh_nonce) }
    : { ct: String(gi.access_ciphertext), nonce: String(gi.access_nonce) };
  await stopCalendarWatches(ctx);
  const revocationId = crypto.randomUUID();
  const work = async (q: Query): Promise<void> => {
    await query(q,
      "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at) VALUES ($1,$2,'google',decode($3,'base64'),decode($4,'base64'),0,$5,$6)",
      [revocationId, ctx.user.id, sealed.ct, sealed.nonce, addMs(ctx, 3_600_000), ts(ctx.now)]);
    await query(q,
      "WITH m AS (DELETE FROM google_messages WHERE user_id = $1), e AS (DELETE FROM calendar_events WHERE user_id = $1 AND source = 'GOOGLE') DELETE FROM google_integrations WHERE user_id = $1",
      [ctx.user.id]);
    await query(q, "DELETE FROM google_calendar_channels WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM calendar_changes WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(q, ctx.user.id, "calendar", ctx.now);
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  const drive = await one(ctx.deps.query,
    "SELECT 1 FROM google_drive_connections WHERE user_id = $1", [ctx.user.id]);
  if (!drive) {
    // This was the last Google connection: older waiting revocations become due now.
    await query(ctx.deps.query,
      "UPDATE oauth_revocations SET next_attempt_at = $3 WHERE user_id = $1 AND provider = 'google' AND id <> $2",
      [ctx.user.id, revocationId, ts(ctx.now)]);
    let token: string | null = null;
    try {
      const key = ctx.env.TOKEN_ENCRYPTION_KEY ? await masterKey(ctx.env.TOKEN_ENCRYPTION_KEY) : null;
      if (key) {token = await open(key, sealed.ct, sealed.nonce, ctx.user.id, PURPOSE);}
    } catch {
      token = null;
    }
    if (token !== null && await revokeGoogle(http(ctx), token)) {
      await query(ctx.deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [revocationId]);
    }
    await endOlderGoogle({ ...ctx.deps, fetch: http(ctx) }, ctx.env, ctx.now, ctx.user.id, revocationId);
  }
  return noContent(ctx.rid);
};
