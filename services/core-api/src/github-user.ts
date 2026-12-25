/**
 * GitHub App user authorization: the user-to-server token of one Push user. Both tokens are sealed with
 * TOKEN_ENCRYPTION_KEY like google_integrations, are never logged and never leave core except through
 * the push-token and pull-request internal routes code-api calls for one approved publish.
 */

import { github, outside } from "./outside.ts";
import { base64ToBytes, bytesToBase64, decryptAes, encryptAes, masterKey } from "./crypto.ts";
import { one, query } from "./db.ts";
import type { Row } from "./db.ts";
import type { JsonObject } from "./json.ts";
import { ts } from "./page.ts";
import { formatJsonTimestamp } from "./time.ts";
import type { Ctx } from "./types.ts";
import { errorForLog } from "./error-log.ts";

export const GITHUB_USER_PURPOSE = "github_user";
const PURPOSE = GITHUB_USER_PURPOSE;
/** What the token calls need, so the hourly cron can make them without a request. */
type Api = Pick<Ctx, "deps" | "env" | "now">;
/** Refresh this long before the access token expires, so a push never starts with a token about to lapse. */
const EXPIRY_MARGIN_MS = 60_000;

const SELECT = `SELECT github_login, encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce,
  access_expires_at, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, refresh_expires_at
  FROM github_user_tokens WHERE user_id = $1`;
const UPSERT = `INSERT INTO github_user_tokens (user_id, github_login, access_ciphertext, access_nonce, access_expires_at, refresh_ciphertext, refresh_nonce, refresh_expires_at, created_at, updated_at)
  VALUES ($1, $2, decode($3, 'base64'), decode($4, 'base64'), $5, decode($6, 'base64'), decode($7, 'base64'), $8, $9, $9)
  ON CONFLICT (user_id) DO UPDATE SET github_login = COALESCE(EXCLUDED.github_login, github_user_tokens.github_login),
    access_ciphertext = EXCLUDED.access_ciphertext, access_nonce = EXCLUDED.access_nonce, access_expires_at = EXCLUDED.access_expires_at,
    refresh_ciphertext = EXCLUDED.refresh_ciphertext, refresh_nonce = EXCLUDED.refresh_nonce, refresh_expires_at = EXCLUDED.refresh_expires_at,
    updated_at = EXCLUDED.updated_at`;
/** A refreshed pair replaces only the pair it came from: a disconnect or a newer pair since then stays. */
const REPLACE = `UPDATE github_user_tokens SET access_ciphertext = decode($2, 'base64'), access_nonce = decode($3, 'base64'), access_expires_at = $4,
  refresh_ciphertext = decode($5, 'base64'), refresh_nonce = decode($6, 'base64'), refresh_expires_at = $7, updated_at = $8
  WHERE user_id = $1 AND refresh_ciphertext = decode($9, 'base64')`;
const DELETE = "DELETE FROM github_user_tokens WHERE user_id = $1";
/** Only the pair that failed: a concurrent refresh may already have stored a newer one. */
const DELETE_STALE = "DELETE FROM github_user_tokens WHERE user_id = $1 AND refresh_ciphertext = decode($2, 'base64')";

/** What GitHub's token endpoint hands back. Expiries are null when the app does not expire user tokens. */
export interface UserGrant {
  accessToken: string;
  accessExpiresAt: string | null;
  refreshToken: string | null;
  refreshExpiresAt: string | null;
}

export interface UserAuthorization {
  authorized: boolean;
  login: string | null;
}

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isConfigured = (ctx: Api): boolean =>
  Boolean(ctx.env.GITHUB_APP_CLIENT_ID && ctx.env.GITHUB_APP_CLIENT_SECRET && ctx.env.TOKEN_ENCRYPTION_KEY);

const expiryOf = (ctx: Api, seconds: unknown): string | null => {
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? formatJsonTimestamp(new Date(ctx.now.getTime() + value * 1000)) : null;
};

/** True while `at` (null: never expires) is still ahead of now by the margin. */
const isLive = (ctx: Ctx, at: unknown, margin: number): boolean =>
  at === null || at === undefined || Date.parse(String(ts(at))) - margin > ctx.now.getTime();

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "user-agent": "push-core",
  "x-github-api-version": "2022-11-28",
});

const seal = async (key: CryptoKey, text: string, userId: string): Promise<{ ct: string; nonce: string }> => {
  const out = await encryptAes(key, text, userId, PURPOSE);
  return { ct: bytesToBase64(out.ciphertext), nonce: bytesToBase64(out.nonce) };
};

const open = (key: CryptoKey, ct: unknown, nonce: unknown, userId: string): Promise<string> =>
  decryptAes(key, base64ToBytes(String(ct).replaceAll(/\s+/g, "")), base64ToBytes(String(nonce).replaceAll(/\s+/g, "")), userId, PURPOSE);

/**
 * POST https://github.com/login/oauth/access_token. Null when GitHub refuses the grant (it answers 200
 * with `error`, e.g. bad_verification_code or bad_refresh_token); throws on any other failure.
 */
const tokenRequest = async (ctx: Api, params: Readonly<Record<string, string>>): Promise<UserGrant | null> => {
  const res = await outside(ctx.deps.fetch ?? fetch, "tokenChange", "GITHUB_API_ERROR")("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "push-core" },
    body: JSON.stringify({
      client_id: String(ctx.env.GITHUB_APP_CLIENT_ID), client_secret: String(ctx.env.GITHUB_APP_CLIENT_SECRET), ...params,
    }),
  });
  // Not GitHub's answer about the grant (outage, or our client credentials): keep what is stored.
  if (!res.ok) {throw new Error(`github token endpoint ${res.status}`);}
  const body: unknown = await res.json().catch(() => null);
  if (!isJsonObject(body)) {throw new Error("github token endpoint answered no JSON");}
  if (typeof body.access_token !== "string" || !body.access_token) {return null;}
  return {
    accessToken: body.access_token,
    accessExpiresAt: expiryOf(ctx, body.expires_in),
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    refreshExpiresAt: expiryOf(ctx, body.refresh_token_expires_in),
  };
};

const loginOf = async (ctx: Ctx, token: string): Promise<string | null> => {
  try {
    const res = await github(ctx)("https://api.github.com/user", { headers: githubHeaders(token) });
    if (!res.ok) {return null;}
    const body: unknown = await res.json();
    return isJsonObject(body) && typeof body.login === "string" && body.login ? body.login : null;
  } catch {
    return null;
  }
};

/** `used` is the stored refresh token a refresh was made with; a new authorization has none. */
const save = async (ctx: Ctx, userId: string, login: string | null, grant: UserGrant, used?: string): Promise<void> => {
  const key = await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY));
  const access = await seal(key, grant.accessToken, userId);
  const refresh = grant.refreshToken ? await seal(key, grant.refreshToken, userId) : null;
  const pair = [access.ct, access.nonce, grant.accessExpiresAt, refresh?.ct ?? null, refresh?.nonce ?? null, grant.refreshExpiresAt, ts(ctx.now)];
  if (used === undefined) {await query(ctx.deps.query, UPSERT, [userId, login, ...pair]);}
  else {await query(ctx.deps.query, REPLACE, [userId, ...pair, used]);}
};

const load = (ctx: Ctx, userId: string): Promise<Row | null> => one(ctx.deps.query, SELECT, [userId]);

/**
 * Trades the `code` GitHub sent to the callback for the user's tokens and stores them sealed.
 * Returns null when stored, else an error reason for the app redirect.
 */
export const storeUserAuthorization = async (ctx: Ctx, userId: string, code: string): Promise<string | null> => {
  if (!isConfigured(ctx)) {return "not_configured";}
  let grant: UserGrant | null;
  try {
    grant = await tokenRequest(ctx, { code });
  } catch {
    return "exchange_failed";
  }
  if (!grant) {return "exchange_failed";}
  await save(ctx, userId, await loginOf(ctx, grant.accessToken), grant);
  return null;
};

/** For the status route: no network, no decryption. Authorized while the access token or its refresh token is live. */
export const userAuthorization = async (ctx: Ctx, userId: string): Promise<UserAuthorization> => {
  const row = await load(ctx, userId);
  if (!row) {return { authorized: false, login: null };}
  const refreshable = Boolean(row.refresh_ciphertext) && isLive(ctx, row.refresh_expires_at, 0);
  return {
    authorized: isLive(ctx, row.access_expires_at, 0) || refreshable,
    login: typeof row.github_login === "string" && row.github_login ? row.github_login : null,
  };
};

/**
 * A live user access token, refreshed (and the new pair stored) when it is about to expire. Null when
 * the user has not authorized, the server cannot use user tokens, or GitHub refused the refresh; a
 * refused refresh (revoked, refresh token expired) also deletes the stored pair.
 */
export const userAccessToken = async (ctx: Ctx, userId: string): Promise<string | null> => {
  if (!isConfigured(ctx)) {return null;}
  const row = await load(ctx, userId);
  if (!row) {return null;}
  const key = await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY));
  let access: string;
  try {
    access = await open(key, row.access_ciphertext, row.access_nonce, userId);
  } catch (error) {
    // Sealed under another key or for another user: unusable, so it goes. A wrong key would drop every one.
    console.error(`stored GitHub token could not be opened, dropped: ${errorForLog(error)}`);
    await query(ctx.deps.query, DELETE, [userId]);
    return null;
  }
  if (isLive(ctx, row.access_expires_at, EXPIRY_MARGIN_MS)) {return access;}
  if (!row.refresh_ciphertext || !isLive(ctx, row.refresh_expires_at, 0)) {
    await query(ctx.deps.query, DELETE, [userId]);
    return null;
  }
  let grant: UserGrant | null;
  try {
    grant = await tokenRequest(ctx, { grant_type: "refresh_token", refresh_token: await open(key, row.refresh_ciphertext, row.refresh_nonce, userId) });
  } catch {
    // GitHub unreachable: keep the pair for the next try, push with the app this time.
    return null;
  }
  if (!grant) {
    await query(ctx.deps.query, DELETE_STALE, [userId, String(row.refresh_ciphertext).replaceAll(/\s+/g, "")]);
    return null;
  }
  await save(ctx, userId, null, grant, String(row.refresh_ciphertext).replaceAll(/\s+/g, ""));
  return grant.accessToken;
};

const deleteAtGithub = (ctx: Api, what: "token" | "grant", accessToken: string): Promise<Response> => {
  const clientId = String(ctx.env.GITHUB_APP_CLIENT_ID);
  return github(ctx)(`https://api.github.com/applications/${encodeURIComponent(clientId)}/${what}`, {
    method: "DELETE",
    headers: {
      authorization: `Basic ${btoa(`${clientId}:${String(ctx.env.GITHUB_APP_CLIENT_SECRET)}`)}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({ access_token: accessToken }),
    signal: AbortSignal.timeout(10_000),
  });
};

/**
 * Account deletion: ends the user's whole authorization of our GitHub App (every token, and the entry in their
 * authorized apps). It never uninstalls the App, which an organisation may share. True once nothing is left to
 * end. GitHub accepts only a live access token here, so a stored refresh token is traded first; it works once, so
 * keep() must store its successor before the grant is deleted.
 */
export const revokeGithubGrant = async (ctx: Api, token: string, keep: (refreshToken: string) => Promise<void>): Promise<boolean> => {
  if (!isConfigured(ctx)) {return false;}
  try {
    let access = token;
    if (token.startsWith("ghr_")) {
      const grant = await tokenRequest(ctx, { grant_type: "refresh_token", refresh_token: token });
      // Refused: the user already removed the authorization, or it expired unused.
      if (!grant) {return true;}
      if (grant.refreshToken) {await keep(grant.refreshToken);}
      access = grant.accessToken;
    }
    const res = await deleteAtGithub(ctx, "grant", access);
    // 404 and 422: GitHub no longer knows the token.
    return res.ok || res.status === 404 || res.status === 422;
  } catch {
    return false;
  }
};

/**
 * Revokes the stored access token at GitHub (best effort: a failure does not keep the tokens) and
 * deletes the stored pair.
 */
export const revokeUserAuthorization = async (ctx: Ctx, userId: string): Promise<void> => {
  const row = await load(ctx, userId);
  if (!row) {return;}
  if (isConfigured(ctx)) {
    try {
      const access = await open(await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY)), row.access_ciphertext, row.access_nonce, userId);
      const res = await deleteAtGithub(ctx, "token", access);
      // 404: already expired or revoked.
      if (!res.ok && res.status !== 404) {console.error("github user token revoke failed", { status: res.status });}
    } catch {
      console.error("github user token revoke failed");
    }
  }
  await query(ctx.deps.query, DELETE, [userId]);
};
