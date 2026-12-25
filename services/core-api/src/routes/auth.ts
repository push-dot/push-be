import { outside } from "../outside.ts";
import { createSocialAccount } from "./phone-auth.ts";
import { endAllConnections } from "../connections-off.ts";
import { stopCalendarWatches } from "./google-calendar.ts";
import { verifyPkce } from "../crypto.ts";
import { isMissingRelation, isUndefinedColumn, isUnique, query, one } from "../db.ts";
import type { Row } from "../db.ts";
import { FREE_MAIL } from "../free-mail.ts";
import { HttpError, asBool, data, randomToken, sha256Hex, withTrace } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { noteSignup } from "../signup-risk.ts";
import type { Ctx, UserRow } from "../types.ts";
import { revokeAppleGrant, takeWebToken } from "./apple-auth.ts";
import { NEWEST_TERMS_VERSION } from "../terms-versions.ts";
import { fillProviderProfile } from "./provider-profile.ts";
import { readObject } from "./recruiting-shared.ts";
import { endBillingKeys, stopTossRenewal } from "./toss-billing.ts";
import { callbackOrigin } from "../oauth-origin.ts";

const ACCESS_TTL = 900;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_MS = 10 * 60 * 1000;
const EXCHANGE_MS = 60 * 1000;
const REAUTH_MS = 10 * 60 * 1000;
const LOCAL_CALLBACK = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/auth\/callback$/;
const CONSENTED_TERMS_USER = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = users.id AND c.age14_at IS NOT NULL) AS consented_terms_version";
const CONSENTED_TERMS_U = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = u.id AND c.age14_at IS NOT NULL) AS consented_terms_version";
const USER_BY_ID_BASE = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;
const USER_BY_ID = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, (SELECT company_id FROM company_members WHERE company_members.user_id = users.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = users.id) AS company_role, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;
const USER_BY_TOKEN_BASE = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, t.expires_at AS token_expires_at, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;
const USER_BY_TOKEN = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, (SELECT company_id FROM company_members WHERE company_members.user_id = u.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = u.id) AS company_role, t.expires_at AS token_expires_at, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;

const REVOKE_ALL = "WITH refreshed AS (UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL) UPDATE access_tokens SET expires_at = $2 WHERE user_id = $1";
const ROTATE_REFRESH = "WITH revoked AS (UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = 'rotated' WHERE id = $1 AND revoked_at IS NULL RETURNING id), expired AS (UPDATE access_tokens SET expires_at = $2 WHERE refresh_token_id IN (SELECT id FROM revoked)) SELECT id FROM revoked";
// Logout deletes the device row of push token ($3). Without a token (device unknown, rows hold no session link) the Push app (app = push) deletes all its rows; push-bot deletes none.
const LOGOUT = "WITH target AS (SELECT id, user_id FROM refresh_tokens WHERE token_hash = $1), revoked AS (UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = 'logout' WHERE id IN (SELECT id FROM target) AND revoked_at IS NULL), devices AS (DELETE FROM user_devices WHERE user_id IN (SELECT user_id FROM target) AND ($3::text IS NULL AND $4::text = 'push' OR token = $3::text) AND app = $4::text) UPDATE access_tokens SET expires_at = $2 WHERE refresh_token_id IN (SELECT id FROM target)";

const INSERT_EXCHANGE = "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, used_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11)";
const INSERT_EXCHANGE_WITH_PICTURE = "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, used_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type, picture_url) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12)";
const EXCHANGE_COLS = "code, user_id, code_challenge, expires_at, used_at, provider, provider_subject, email, email_verified, display_name, account_type";

const userBy = async (ctx: Omit<Ctx, "user">, sql: string, fallback: string, params: Array<unknown>): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
    return one(ctx.deps.query, fallback, params);
  }
};

const asRecord = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const toDate = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));

const textOrNull = (value: unknown): string | null =>
  (value === null || value === undefined) || value === "" ? null : String(value);

// A row selected without the consent column (the base fallback, or a test double) has no gate to fail.
const termsVersionOf = (value: unknown): string | null => value === undefined ? NEWEST_TERMS_VERSION : textOrNull(value);

export const emailTaken = (row: Row): HttpError => {
  const employer = asBool(row.is_employer);
  const accountType = employer ? "EMPLOYER" : "PERSONAL";
  const message = employer
    ? "이 이메일로 가입한 기업 계정이 있어요"
    : "이 이메일로 가입한 개인 계정이 있어요";
  return new HttpError(409, "EMAIL_TAKEN", message, { accountType });
};

const allowedRedirect = (redirect: string, origins: string | undefined, dev: boolean): boolean => {
  if (redirect === "push://auth/callback") {return true;}
  const local = dev ? LOCAL_CALLBACK.exec(redirect) : null;
  if (local) {
    const port = Number(local[1]);
    return port >= 1 && port <= 65_535;
  }
  let target: URL;
  try { target = new URL(redirect); } catch { return false; }
  if (target.protocol !== "http:" && target.protocol !== "https:") {return false;}
  if (target.pathname !== "/auth/callback" || target.search || target.hash || target.username || target.password) {return false;}
  return (origins ?? "").split(",").map((item) => item.trim()).filter(Boolean).some((origin) => {
    try {
      const base = new URL(origin);
      return (base.pathname === "/" || base.pathname === "") && base.origin === target.origin;
    } catch {
      return false;
    }
  });
};

const accountTypeFrom = (value: string | null): "PERSONAL" | "EMPLOYER" => {
  if ((value === null || value === undefined) || value === "" || value === "PERSONAL") {return "PERSONAL";}
  if (value === "EMPLOYER") {return "EMPLOYER";}
  throw new HttpError(400, "VALIDATION_ERROR", "must be PERSONAL or EMPLOYER", { field: "accountType" });
};

const githubPrimaryEmail = async (fetchImpl: typeof fetch, access: string): Promise<{ email: string | null; verified: boolean }> => {
  try {
    const res = await fetchImpl("https://api.github.com/user/emails", {
      headers: { authorization: "Bearer " + access, accept: "application/json", "user-agent": "push-be" },
    });
    if (!res.ok) {return { email: null, verified: false };}
    const body: unknown = await res.json();
    if (!Array.isArray(body)) {return { email: null, verified: false };}
    for (const item of body) {
      if (!item || typeof item !== "object") {continue;}
      const row = asRecord(item);
      if (row.primary && row.verified && typeof row.email === "string" && row.email.trim()) {
        return { email: row.email.trim().toLowerCase(), verified: true };
      }
    }
    return { email: null, verified: false };
  } catch {
    return { email: null, verified: false };
  }
};

const PROVIDERS = new Map([
  ["google", {
    auth: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    user: "https://openidconnect.googleapis.com/v1/userinfo",
  }],
  ["github", {
    auth: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    user: "https://api.github.com/user",
  }],
]);

function providerCfg(env: Ctx["env"], provider: string) {
  const endpoints = PROVIDERS.get(provider);
  if (!endpoints) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const id = provider === "google" ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID;
  const secret = provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET;
  if (!id || !secret) {throw new HttpError(503, "NOT_CONFIGURED", `oauth provider ${provider} is not configured`);}
  return { id, secret, ...endpoints };
}

function appleCfg(env: Ctx["env"]) {
  const id = env.APPLE_CLIENT_ID || "";
  if (!id || !env.APPLE_TEAM_ID || !env.APPLE_KEY_ID || !env.APPLE_PRIVATE_KEY) {
    throw new HttpError(503, "NOT_CONFIGURED", "oauth provider apple is not configured");
  }
  return { id, secret: "form-post", auth: "https://appleid.apple.com/auth/authorize", token: "", user: "" };
}

function userFrom(row: Row): UserRow {
  return {
    id: String(row.id),
    displayName: String(row.display_name ?? ""),
    locale: String(row.locale ?? "ko"),
    email: (row.email === null || row.email === undefined) ? "" : String(row.email),
    provider: (row.provider === null || row.provider === undefined) ? "" : String(row.provider),
    plan: String(row.plan ?? "FREE"),
    subscriptionStatus: String(row.subscription_status ?? "NONE"),
    stripeCustomerId: (row.stripe_customer_id === null || row.stripe_customer_id === undefined) ? null : String(row.stripe_customer_id),
    periodEndsAt: (row.period_ends_at === null || row.period_ends_at === undefined) ? null : String(row.period_ends_at),
    createdAt: String(row.created_at),
    accountType: asBool(row.is_employer) ? "EMPLOYER" : "PERSONAL",
    companyId: textOrNull(row.company_id),
    companyRole: textOrNull(row.company_role),
    termsVersion: termsVersionOf(row.consented_terms_version),
  };
}

export async function resolveUser(ctx: Omit<Ctx, "user">, token: string): Promise<UserRow> {
  const env = ctx.env;
  if (env.APP_ENV === "development" && env.DEV_AUTH_TOKEN && token === env.DEV_AUTH_TOKEN) {
    const id = env.DEV_USER_ID || "";
    const row = await userBy(ctx, USER_BY_ID, USER_BY_ID_BASE, [id]);
    if (!row) {throw new HttpError(401, "UNAUTHENTICATED", "dev user not seeded");}
    return userFrom(row);
  }
  const hash = await sha256Hex(token);
  const cache = ctx.deps.authCache;
  const nowMs = ctx.now.getTime();
  const reads = ctx.request.method === "GET";
  const cached = reads ? cache?.get(hash, nowMs) : undefined;
  if (cached) {return { ...cached };}
  const row = await userBy(ctx, USER_BY_TOKEN, USER_BY_TOKEN_BASE, [hash]);
  if (!row) {throw new HttpError(401, "UNAUTHENTICATED", "invalid access token");}
  const expiresMs = Date.parse(String(row.token_expires_at));
  if (nowMs > expiresMs) {
    throw new HttpError(401, "TOKEN_EXPIRED", "access token expired");
  }
  const user = userFrom(row);
  if (reads) {cache?.put(hash, user, nowMs, expiresMs);}
  else {cache?.dropUser(user.id);}
  return user;
}

function sessionBody(access: string, refresh: string, user: UserRow) {
  return {
    accessToken: access,
    refreshToken: refresh,
    expiresIn: ACCESS_TTL,
    user: {
      id: user.id,
      displayName: user.displayName,
      locale: user.locale,
      accountType: user.accountType,
      companyId: user.companyId,
      companyRole: user.companyRole,
    },
  };
}

export async function issue(ctx: Ctx, userId: string, loginAt?: string) {
  const access = randomToken();
  const refresh = randomToken();
  const accessHash = await sha256Hex(access);
  const refreshHash = await sha256Hex(refresh);
  const refreshId = crypto.randomUUID();
  const accessId = crypto.randomUUID();
  const refreshExp = new Date(ctx.now.getTime() + REFRESH_MS).toISOString();
  const accessExp = new Date(ctx.now.getTime() + ACCESS_TTL * 1000).toISOString();
  const created = ctx.now.toISOString();
  const [, row] = await Promise.all([
    query(ctx.deps.query,
      "WITH rt AS (INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at, login_at) VALUES ($1,$2,$3,$4,NULL,$5,$9) RETURNING id) INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at, created_at) SELECT $6,$2,$7,rt.id,$8,$5 FROM rt",
      [refreshId, userId, refreshHash, refreshExp, created, accessId, accessHash, accessExp, loginAt ?? created]),
    userBy(ctx, USER_BY_ID, USER_BY_ID_BASE, [userId]),
  ]);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  return sessionBody(access, refresh, userFrom(row));
}

function requireString(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return value;
}

export async function oauthStart(ctx: Ctx): Promise<Response> {
  const provider = ctx.url.pathname.split("/")[4] || "";
  if (provider !== "apple" && !PROVIDERS.has(provider)) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const accountType = accountTypeFrom(ctx.url.searchParams.get("accountType"));
  if ((provider === "github" || provider === "apple") && accountType === "EMPLOYER") {
    throw new HttpError(400, "VALIDATION_ERROR", "not allowed", { field: "accountType" });
  }
  const cfg = provider === "apple" ? appleCfg(ctx.env) : providerCfg(ctx.env, provider);
  const method = ctx.url.searchParams.get("codeChallengeMethod") || "";
  const challenge = ctx.url.searchParams.get("codeChallenge") || "";
  const redirect = ctx.url.searchParams.get("redirectUri") || "";
  if (method !== "S256") {throw new HttpError(400, "VALIDATION_ERROR", "must be S256", { field: "codeChallengeMethod" });}
  if (!challenge) {throw new HttpError(400, "VALIDATION_ERROR", "required", { field: "codeChallenge" });}
  if (!allowedRedirect(redirect, ctx.env.OAUTH_REDIRECT_ORIGINS, ctx.env.APP_ENV === "development")) {
    throw new HttpError(400, "VALIDATION_ERROR", "not allowed", { field: "redirectUri" });
  }
  const state = randomToken();
  const origin = callbackOrigin(ctx, provider === "apple" ? "apple" : provider === "github" ? "github_login" : "google");
  const callback = origin + "/api/v1/auth/" + provider + "/callback";
  const expires = new Date(ctx.now.getTime() + STATE_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose, account_type) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,'LOGIN',$8)",
    [state, provider, challenge, callback, redirect, expires.toISOString(), ctx.now.toISOString(), accountType]);
  const q = new URLSearchParams({
    client_id: cfg.id,
    redirect_uri: callback,
    response_type: "code",
    state,
  });
  if (provider === "google") {
    q.set("scope", "openid email profile");
    q.set("access_type", "offline");
  } else if (provider === "apple") {
    q.set("scope", "name email");
    q.set("response_mode", "form_post");
  } else {
    q.set("scope", "read:user user:email");
  }
  return data(200, {
    authorizationUrl: cfg.auth + "?" + q.toString(),
    state,
    expiresAt: ts(expires),
  }, ctx.rid);
}

// Google sends `hd` only for Workspace accounts; employers may not sign in with a personal Google account.
const isWorkspaceAccount = (email: string | null, hostedDomain: string): boolean =>
  hostedDomain !== "" && !FREE_MAIL.has(hostedDomain) && email !== null && email.endsWith("@" + hostedDomain);

/** The redirect that ends a web sign-in: back to the client that started it, with a code or an error. */
export const backToClient = (ctx: Ctx, rec: Row) => (name: "code" | "error", value: string): Response => new Response(null, {
  status: 302,
  headers: {
    location: String(rec.final_uri || "push://auth/callback") + "?" + name + "=" + encodeURIComponent(value) + "&state=" + encodeURIComponent(String(rec.state)),
    "x-request-id": ctx.rid,
  },
});

export async function oauthCallback(ctx: Ctx): Promise<Response> {
  const provider = ctx.url.pathname.split("/")[4] || "";
  const cfg = providerCfg(ctx.env, provider);
  const code = ctx.url.searchParams.get("code") || "";
  const state = ctx.url.searchParams.get("state") || "";
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, account_type",
    [state]);
  if (!rec) {throw new HttpError(401, "UNAUTHENTICATED", "invalid state");}
  if (ctx.now.getTime() > Date.parse(String(rec.expires_at)) || String(rec.provider) !== provider) {
    throw new HttpError(401, "UNAUTHENTICATED", "state expired");
  }
  // The browser stands on this page, so from here on every end goes back to the client, never as JSON.
  const back = backToClient(ctx, rec);
  const failed = (step: string, error: unknown): Response => {
    console.error(`oauth ${provider} ${step} failed: ${errorForLog(error)}`);
    return back("error", "PROVIDER_ERROR");
  };
  const denied = ctx.url.searchParams.get("error");
  if (denied || !code) {return back("error", denied === "access_denied" ? "SIGN_IN_CANCELLED" : "PROVIDER_ERROR");}
  const fetchImpl = withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "signIn"));
  let access: string;
  try {
    const form = new URLSearchParams({
      client_id: cfg.id,
      client_secret: cfg.secret,
      code,
      redirect_uri: String(rec.redirect_uri),
      grant_type: "authorization_code",
    });
    const tokenRes = await fetchImpl(cfg.token, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const token = asRecord(await tokenRes.json()).access_token;
    if (!tokenRes.ok || typeof token !== "string" || !token) {throw new Error("exchange");}
    access = token;
  } catch (error) {
    return failed("token exchange", error);
  }
  const identityHeaders = { authorization: "Bearer " + access, accept: "application/json", "user-agent": "push-be" };
  let subject: string;
  let name: string;
  let email: string | null = null;
  let emailVerified = false;
  let hostedDomain = "";
  let picture: string | null;
  try {
    // GitHub's API rejects requests without a User-Agent (403); Workers' fetch sends none by default.
    const ident = await fetchImpl(cfg.user, { headers: identityHeaders });
    if (!ident.ok) {throw new Error("identity");}
    const body = asRecord(await ident.json());
    subject = textOf(body.sub) || ((body.id !== null && body.id !== undefined) ? String(body.id) : "");
    if (!subject) {throw new Error("subject");}
    name = textOf(body.name) || textOf(body.login) || textOf(body.email) || "user";
    picture = textOf(body.picture) || textOf(body.avatar_url) || null;
    if (provider === "google") {
      const raw = textOf(body.email).trim().toLowerCase();
      email = raw || null;
      emailVerified = body.email_verified === true && email !== null;
      hostedDomain = textOf(body.hd).trim().toLowerCase();
    }
  } catch (error) {
    return failed("identity fetch", error);
  }
  if (provider === "github") {
    const picked = await githubPrimaryEmail(fetchImpl, access);
    email = picked.email;
    emailVerified = picked.verified;
  }
  const accountType = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  if (provider === "google" && accountType === "EMPLOYER" && !isWorkspaceAccount(email, hostedDomain)) {
    return back("error", "EMPLOYER_WORKSPACE_REQUIRED");
  }
  const codeValue = randomToken();
  const expires = new Date(ctx.now.getTime() + EXCHANGE_MS).toISOString();
  const exchangeRow = [codeValue, null, String(rec.code_challenge), expires, ctx.now.toISOString(), provider, subject, email, emailVerified, name, accountType];
  await query(ctx.deps.query, INSERT_EXCHANGE_WITH_PICTURE, [...exchangeRow, picture])
    .catch((error: unknown) => {
      if (!isUndefinedColumn(error)) {throw error;}
      return query(ctx.deps.query, INSERT_EXCHANGE, exchangeRow);
    });
  return back("code", codeValue);
}

export const clearDeletion = async (ctx: Ctx, userId: string): Promise<void> => {
  await query(ctx.deps.query, "UPDATE users SET deletion_requested_at = NULL WHERE id = $1 AND deletion_requested_at IS NOT NULL", [userId])
    .catch((error: unknown) => { if (!isUndefinedColumn(error)) {throw error;} });
  await query(ctx.deps.query, "UPDATE companies SET deletion_requested_at = NULL WHERE id IN (SELECT company_id FROM company_members WHERE user_id = $1 AND role = 'ADMIN')", [userId])
    .catch((error: unknown) => { if (!isUndefinedColumn(error) && !isMissingRelation(error)) {throw error;} });
};

const accountLabel = (row: Row): "PERSONAL" | "EMPLOYER" =>
  asBool(row.is_employer) ? "EMPLOYER" : "PERSONAL";

const resolveOAuthUser = async (ctx: Ctx, rec: Row): Promise<string> => {
  const provider = (rec.provider === null || rec.provider === undefined) || rec.provider === "" ? "" : String(rec.provider);
  if (!provider) {
    if ((rec.user_id === null || rec.user_id === undefined) || rec.user_id === "") {throw new HttpError(400, "EMAIL_NOT_VERIFIED", "email is not verified");}
    return String(rec.user_id);
  }
  const email = (rec.email === null || rec.email === undefined) ? "" : String(rec.email).trim().toLowerCase();
  if (!asBool(rec.email_verified) || !email) {throw new HttpError(400, "EMAIL_NOT_VERIFIED", "email is not verified");}
  const accountType = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  const byIdentity = await one(ctx.deps.query, "SELECT u.id, u.is_employer FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.provider_subject = $2", [provider, String(rec.provider_subject ?? "")]);
  if (byIdentity) {
    if (accountLabel(byIdentity) !== accountType) {throw emailTaken(byIdentity);}
    return String(byIdentity.id);
  }
  const byEmail = await one(ctx.deps.query, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
  if (byEmail) {
    if (accountLabel(byEmail) !== accountType) {throw emailTaken(byEmail);}
    return String(byEmail.id);
  }
  const byProvider = await one(ctx.deps.query, "SELECT id, is_employer FROM users WHERE provider = $1 AND provider_subject = $2", [provider, String(rec.provider_subject ?? "")]);
  if (byProvider) {
    if (accountLabel(byProvider) !== accountType) {throw emailTaken(byProvider);}
    return String(byProvider.id);
  }
  const userId = crypto.randomUUID();
  const now = ctx.now.toISOString();
  try {
    await query(ctx.deps.query,
      "INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [userId, provider, String(rec.provider_subject ?? ""), String(rec.display_name || "user"), "ko", now, email, now, accountType === "EMPLOYER", null]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    const taken = await one(ctx.deps.query, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
    if (!taken) {throw error;}
    if (accountLabel(taken) !== accountType) {throw emailTaken(taken);}
    return String(taken.id);
  }
  await noteSignup(ctx, userId, email);
  return userId;
};

const IDENTITY_USER = "SELECT u.id, u.is_employer FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = $1 AND i.provider_subject = $2";
const BY_PROVIDER = "SELECT id, is_employer FROM users WHERE provider = $1 AND provider_subject = $2";

export const completePersonalSocial = async (ctx: Ctx, rec: Row): Promise<Response> => {
  const provider = String(rec.provider ?? "");
  const subject = String(rec.provider_subject ?? "");
  const wanted = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  const found = await one(ctx.deps.query, IDENTITY_USER, [provider, subject])
    ?? await one(ctx.deps.query, BY_PROVIDER, [provider, subject]);
  const profile = { name: String(rec.display_name ?? ""), picture: rec.picture_url ? String(rec.picture_url) : null };
  if (found) {
    if (accountLabel(found) !== wanted) {throw emailTaken(found);}
    const userId = String(found.id);
    await clearDeletion(ctx, userId);
    await fillProviderProfile(ctx, userId, profile);
    return data(200, await issue(ctx, userId), ctx.rid);
  }
  const rawEmail = (rec.email === null || rec.email === undefined) || String(rec.email).trim() === "" ? null : String(rec.email).trim().toLowerCase();
  const verified = asBool(rec.email_verified) && (rawEmail !== null && rawEmail !== undefined);
  if (provider !== "apple" && !verified) {throw new HttpError(400, "EMAIL_NOT_VERIFIED", "email is not verified");}
  const res = await createSocialAccount(ctx, { provider, subject, email: verified ? rawEmail : null, name: profile.name });
  const created = await one(ctx.deps.query, IDENTITY_USER, [provider, subject]);
  // The name went in with the account; only the photo is left.
  if (created) {await fillProviderProfile(ctx, String(created.id), { ...profile, name: "" });}
  return res;
};

export async function exchange(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const code = requireString(body, "code");
  const verifier = requireString(body, "codeVerifier");
  const rec = await userBy(ctx,
    `SELECT ${EXCHANGE_COLS}, picture_url FROM exchange_codes WHERE code = $1`,
    `SELECT ${EXCHANGE_COLS} FROM exchange_codes WHERE code = $1`,
    [code]);
  if (!rec) {throw new HttpError(401, "UNAUTHENTICATED", "invalid code");}
  if ((rec.used_at !== null && rec.used_at !== undefined) || ctx.now.getTime() > Date.parse(String(rec.expires_at))) {
    throw new HttpError(401, "UNAUTHENTICATED", "code expired or already used");
  }
  if (!verifier || !(await verifyPkce(verifier, String(rec.code_challenge)))) {
    throw new HttpError(401, "UNAUTHENTICATED", "pkce verification failed");
  }
  const marked = await one(ctx.deps.query,
    "UPDATE exchange_codes SET used_at = $2 WHERE code = $1 AND used_at IS NULL RETURNING code",
    [code, ctx.now.toISOString()]);
  if (!marked) {throw new HttpError(401, "UNAUTHENTICATED", "code expired or already used");}
  const provider = (rec.provider === null || rec.provider === undefined) || rec.provider === "" ? "" : String(rec.provider);
  const accountType = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  // Off the code at once, so that a used code holds no token even when the sign-in ends here.
  const keepToken = provider === "apple" ? await takeWebToken(ctx, code) : null;
  if (provider && accountType === "PERSONAL") {
    const res = await completePersonalSocial(ctx, rec);
    if (keepToken) {
      const subject = String(rec.provider_subject ?? "");
      const account = await one(ctx.deps.query, IDENTITY_USER, [provider, subject]) ?? await one(ctx.deps.query, BY_PROVIDER, [provider, subject]);
      if (account) {await keepToken(String(account.id));}
    }
    return res;
  }
  const userId = await resolveOAuthUser(ctx, rec);
  await clearDeletion(ctx, userId);
  return data(200, await issue(ctx, userId), ctx.rid);
}

type RevokeReason = "reuse" | "password_reset" | "account_deleted" | "merged";

export async function revokeAll(ctx: Ctx, userId: string, reason: RevokeReason): Promise<void> {
  await query(ctx.deps.query, REVOKE_ALL, [userId, ctx.now.toISOString(), reason]);
}

export async function refresh(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const token = requireString(body, "refreshToken");
  const hash = await sha256Hex(token);
  const rec = await one(ctx.deps.query,
    "SELECT id, user_id, expires_at, revoked_at, revoked_reason, login_at FROM refresh_tokens WHERE token_hash = $1",
    [hash]);
  if (!rec) {throw new HttpError(401, "REFRESH_REVOKED", "refresh token is not valid");}
  if ((rec.revoked_at !== null && rec.revoked_at !== undefined)) {
    const reason = (rec.revoked_reason === null || rec.revoked_reason === undefined) ? "" : String(rec.revoked_reason);
    if (reason === "rotated" || reason === "reuse") {
      await revokeAll(ctx, String(rec.user_id), "reuse");
      throw new HttpError(401, "SESSION_REPLACED", "refresh token was already used");
    }
    throw new HttpError(401, "REFRESH_REVOKED", "refresh token was revoked");
  }
  if (ctx.now.getTime() > Date.parse(String(rec.expires_at))) {
    throw new HttpError(401, "REFRESH_EXPIRED", "refresh token expired");
  }
  const revoked = await one(ctx.deps.query, ROTATE_REFRESH, [String(rec.id), ctx.now.toISOString()]);
  if (!revoked) {
    await revokeAll(ctx, String(rec.user_id), "reuse");
    throw new HttpError(401, "SESSION_REPLACED", "refresh token was already used");
  }
  return data(200, await issue(ctx, String(rec.user_id), (rec.login_at === null || rec.login_at === undefined) ? undefined : toDate(rec.login_at).toISOString()), ctx.rid);
}

export async function logout(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const token = requireString(body, "refreshToken");
  const pushToken = typeof body.pushToken === "string" && body.pushToken ? body.pushToken : null;
  // A client that does not say which app it is (the Push app before this field) is the Push app.
  const app = body.app ?? "push";
  if (app !== "push" && app !== "push-bot") {throw new HttpError(400, "VALIDATION_ERROR", "unsupported app");}
  if (token) {await query(ctx.deps.query, LOGOUT, [await sha256Hex(token), ctx.now.toISOString(), pushToken, app]);}
  return new Response(null, { status: 204, headers: { "x-request-id": ctx.rid } });
}

/** Marks the account for deletion; logging in within 30 days restores it, then the cron purges it. */
const companyMembership = async (ctx: Ctx): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query,
      "SELECT m.role, m.company_id, (SELECT count(*) FROM company_members o WHERE o.company_id = m.company_id AND o.user_id <> m.user_id) AS others FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1",
      [ctx.user.id]);
  } catch (error) {
    if (isUndefinedColumn(error) || isMissingRelation(error)) {return null;}
    throw error;
  }
};

const SESSION_LOGIN = "SELECT r.login_at FROM access_tokens a JOIN refresh_tokens r ON r.id = a.refresh_token_id WHERE a.token_hash = $1";

const requireRecentLogin = async (ctx: Ctx): Promise<void> => {
  const token = (ctx.request.headers.get("authorization") || "").slice(7);
  if (ctx.env.APP_ENV === "development" && ctx.env.DEV_AUTH_TOKEN && token === ctx.env.DEV_AUTH_TOKEN) {return;}
  const session = await one(ctx.deps.query, SESSION_LOGIN, [await sha256Hex(token)]);
  const loginAt = (session?.login_at === null || session?.login_at === undefined) ? Number.NaN : toDate(session.login_at).getTime();
  if (!(ctx.now.getTime() - loginAt <= REAUTH_MS)) {throw new HttpError(403, "REAUTH_REQUIRED", "sign in again to delete the account");}
};

export const userById = async (ctx: Ctx, id: string): Promise<UserRow | null> => {
  const row = await userBy(ctx, USER_BY_ID, USER_BY_ID_BASE, [id]);
  return row ? userFrom(row) : null;
};

/** Marks ctx.user for deletion and ends its sessions; the cron purges it after 30 days. */
export async function markForDeletion(ctx: Ctx): Promise<void> {
  const membership = await companyMembership(ctx);
  const soleAdmin = (membership !== null && membership !== undefined) && String(membership.role) === "ADMIN" && Number(membership.others ?? 0) === 0;
  if ((membership !== null && membership !== undefined) && String(membership.role) === "ADMIN" && Number(membership.others ?? 0) > 0) {
    throw new HttpError(409, "ADMIN_TRANSFER_REQUIRED", "transfer admin before deleting the account");
  }
  const leaving = soleAdmin ? String(membership?.company_id) : null;
  // At Google, while the token is still here; the rows go with the connections below.
  await stopCalendarWatches(ctx);
  // A restored account must not push to a phone someone else may own by then; the apps register again on the next sign-in.
  // One transaction, so a failure leaves neither half done.
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    await query(q, "UPDATE users SET deletion_requested_at = $2 WHERE id = $1", [ctx.user.id, ctx.now.toISOString()]);
    if (leaving) {
      await query(q, "UPDATE companies SET deletion_requested_at = $2 WHERE id = $1", [leaving, ctx.now.toISOString()]);
      await stopTossRenewal(q, leaving, ctx.now);
    }
    await revokeAll({ ...ctx, deps: { ...ctx.deps, query: q } }, ctx.user.id, "account_deleted");
    await query(q, "DELETE FROM user_devices WHERE user_id = $1", [ctx.user.id]);
    // What the user typed into a secure card goes with the account request, not with the later purge.
    for (const table of ["vault_secrets", "site_sessions", "site_logins", "code_api_keys", "vault_keys"]) {
      await query(q, `DELETE FROM ${table} WHERE user_id = $1`, [ctx.user.id]);
    }
    await endAllConnections(q, ctx.user.id, ctx.now);
  });
  // Best effort: the hourly job deletes a key that is still there.
  if (leaving) {await endBillingKeys(ctx, leaving).catch(() => console.error(JSON.stringify({ tossKeyDeleteError: leaving })));}
}

export async function deleteAccount(ctx: Ctx): Promise<Response> {
  await requireRecentLogin(ctx);
  await markForDeletion(ctx);
  const appleCode = await appleCodeFrom(ctx.request);
  // Best effort: the account is already marked for deletion, so a failed Apple call must not undo it.
  // Only Push Bot's codes may go to Apple: our key is that app's, and Push Bot names itself on every request.
  const fromPushBot = ctx.request.headers.get("x-client-app")?.trim().toLowerCase() === "push-bot";
  if (appleCode && fromPushBot) {await revokeAppleGrant(ctx, appleCode).catch((error: unknown) => console.error(`auth: apple revoke failed for ${ctx.user.id}`, errorForLog(error)));}
  if (appleCode && !fromPushBot) {console.warn("auth: apple revoke skipped, not a push-bot request");}
  return new Response(null, { status: 204, headers: { "x-request-id": ctx.rid } });
}

const appleCodeFrom = async (request: Request): Promise<string> => {
  try {
    const body: unknown = JSON.parse(await request.text() || "{}");
    return textOf(asRecord(body).appleAuthorizationCode).trim();
  } catch {
    return "";
  }
};
