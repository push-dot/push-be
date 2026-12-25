import { createSocialAccount } from "./phone-auth.ts";
import { endAllConnections } from "../connections-off.ts";
import { stopCalendarWatches } from "./google-calendar.ts";
import { verifyPkce } from "../crypto.ts";
import { isMissingRelation, isUndefinedColumn, isUnique, query, one } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, asBool, data, randomToken, sha256Hex } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import { noteSignup } from "../signup-risk.ts";
import type { Ctx, UserRow } from "../types.ts";
import { revokeAppleGrant, takeWebToken } from "./apple-auth.ts";
import { NEWEST_TERMS_VERSION } from "../terms-versions.ts";
import { fillProviderProfile } from "./provider-profile.ts";
import { readObject } from "./recruiting-shared.ts";
import { endBillingKeys, stopTossRenewal } from "./toss-billing.ts";
import { textOf, asRecord } from "./auth-oauth.ts";

const ACCESS_TTL = 900;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const REAUTH_MS = 10 * 60 * 1000;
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
const EXCHANGE_COLS = "code, user_id, code_challenge, expires_at, used_at, provider, provider_subject, email, email_verified, display_name, account_type";

const userBy = async (ctx: Omit<Ctx, "user">, sql: string, fallback: string, params: Array<unknown>): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
    return one(ctx.deps.query, fallback, params);
  }
};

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
