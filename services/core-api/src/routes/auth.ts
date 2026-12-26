import { endAllConnections } from "../connections-off.ts";
import { stopCalendarWatches } from "./google-calendar.ts";
import { verifyPkce } from "../crypto.ts";
import { boundTransaction, lockOwner } from "../billing/credits.ts";
import { isLockTimeout, isMissingRelation, isUndefinedColumn, isUnique, query, one } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, asBool, data, sha256Hex } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import { noteSignup } from "../signup-risk.ts";
import type { Ctx, UserRow } from "../types.ts";
import { revokeAppleGrant, takeWebToken } from "./apple-auth.ts";
import { readObject } from "./recruiting-shared.ts";
import { profilePublicOf } from "./profile-choice.ts";
import { signedInState } from "./signed-in-state.ts";
import { endBillingKeys, stopTossRenewal } from "./toss-billing.ts";
import { textOf, asRecord } from "./auth-oauth.ts";
import { USER_BY_ID, USER_BY_ID_BASE, clearDeletion, issue, issueIfStill, repeatRotated, userBy, userFrom } from "./auth-session.ts";
import { BY_PROVIDER, IDENTITY_USER, accountLabel, completePersonalSocial, emailTaken } from "./social-sign-in.ts";
import { CANCEL_JOBS_IN_COMPANY, CANCEL_OWN_JOBS } from "./company-shared.ts";

const REAUTH_MS = 10 * 60 * 1000;

const REVOKE_ALL = "WITH refreshed AS (UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL) UPDATE access_tokens SET expires_at = $2 WHERE user_id = $1";
// Logout deletes the device row of push token ($3). Without a token (device unknown, rows hold no session link) the Push app (app = push) deletes all its rows; push-bot deletes none.
// `ids` is the sent token, and one step on, the living pair of the same user that replaced it: for a rotated token the
// one that replaces it, for a repeated one the pair that replaced the same token. to_jsonb: also before migration 0202.
const LOGOUT = "WITH target AS (SELECT t.id, t.user_id, t.revoked_reason, to_jsonb(t) ->> 'replaces' AS replaces FROM refresh_tokens t WHERE t.token_hash = $1), "
  + "ids AS (SELECT id FROM target UNION SELECT r.id FROM refresh_tokens r JOIN target ON r.user_id = target.user_id WHERE r.revoked_at IS NULL AND to_jsonb(r) ->> 'replaces' = CASE target.revoked_reason WHEN 'rotated' THEN target.id::text WHEN 'repeated' THEN target.replaces END), "
  + "revoked AS (UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = 'logout' WHERE id IN (SELECT id FROM ids) AND revoked_at IS NULL), devices AS (DELETE FROM user_devices WHERE user_id IN (SELECT user_id FROM target) AND ($3::text IS NULL AND $4::text = 'push' OR token = $3::text) AND app = $4::text) UPDATE access_tokens SET expires_at = $2 WHERE refresh_token_id IN (SELECT id FROM ids)";
// The locks of a repeated refresh, in its order, so that LOGOUT starts after one in progress and sees its pair.
const LOGOUT_OWNER = "SELECT u.id FROM users u JOIN refresh_tokens t ON t.user_id = u.id WHERE t.token_hash = $1 FOR SHARE OF u";
const LOGOUT_BEFORE = "SELECT r.id FROM refresh_tokens t JOIN refresh_tokens r ON r.id = (to_jsonb(t) ->> 'replaces')::uuid WHERE t.token_hash = $1 FOR UPDATE OF r";
const LOGOUT_SENT = "SELECT id FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE";
const EXCHANGE_COLS = "code, user_id, code_challenge, expires_at, used_at, provider, provider_subject, email, email_verified, display_name, account_type";

const toDate = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));

function requireString(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return value;
}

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

export async function exchange(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const code = requireString(body, "code");
  const verifier = requireString(body, "codeVerifier");
  const profilePublic = profilePublicOf(body);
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
    const res = await completePersonalSocial(ctx, rec, profilePublic);
    if (keepToken) {
      const subject = String(rec.provider_subject ?? "");
      const account = await one(ctx.deps.query, IDENTITY_USER, [provider, subject]) ?? await one(ctx.deps.query, BY_PROVIDER, [provider, subject]);
      if (account) {await keepToken(String(account.id));}
    }
    return res;
  }
  const userId = await resolveOAuthUser(ctx, rec);
  await clearDeletion(ctx, userId);
  const tokens = await issue(ctx, userId);
  return data(200, { ...tokens, ...await signedInState(ctx, userId) }, ctx.rid);
}

type RevokeReason = "reuse" | "password_reset" | "account_deleted" | "merged";

export async function revokeAll(ctx: Ctx, userId: string, reason: RevokeReason): Promise<void> {
  await query(ctx.deps.query, REVOKE_ALL, [userId, ctx.now.toISOString(), reason]);
}

// Reasons of a token that was used up: sending it again ends every session, except the one repeat below.
const USED_UP = new Set(["rotated", "reuse", "repeated"]);

// The users row first: a pair being written for this user is committed before the ending reads which sessions there are.
const endReused = async (ctx: Ctx, userId: string): Promise<void> => {
  try {
    await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
      await boundTransaction(q, "3s");
      await lockOwner(q, "PERSONAL", userId);
      await revokeAll({ ...ctx, deps: { ...ctx.deps, query: q } }, userId, "reuse");
    });
  } catch (error) {
    if (!isLockTimeout(error)) {throw error;}
    // Without the lock rather than not at all.
    await revokeAll(ctx, userId, "reuse");
  }
};

/** A used token sent again: a fresh pair if its replacement was never used, else all sessions end. */
const sentAgain = async (ctx: Ctx, rec: Row, reason: string): Promise<Response> => {
  const session = reason === "rotated" ? await repeatRotated(ctx, String(rec.user_id), String(rec.id)) : null;
  if (session) {return data(200, session, ctx.rid);}
  console.warn("refresh reused: sessions ended");
  await endReused(ctx, String(rec.user_id));
  throw new HttpError(401, "SESSION_REPLACED", "refresh token was already used");
};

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
    if (USED_UP.has(reason)) {return sentAgain(ctx, rec, reason);}
    throw new HttpError(401, "REFRESH_REVOKED", "refresh token was revoked");
  }
  if (ctx.now.getTime() > Date.parse(String(rec.expires_at))) {
    throw new HttpError(401, "REFRESH_EXPIRED", "refresh token expired");
  }
  const session = await issueIfStill(ctx, String(rec.user_id), {
    rotates: String(rec.id),
    loginAt: (rec.login_at === null || rec.login_at === undefined) ? undefined : toDate(rec.login_at).toISOString(),
  });
  if (session) {return data(200, session, ctx.rid);}
  // Another use of this token got there first, or a change of the account ended it.
  const ended = await one(ctx.deps.query, "SELECT revoked_reason FROM refresh_tokens WHERE id = $1", [String(rec.id)]);
  const reason = String(ended?.revoked_reason ?? "");
  if (USED_UP.has(reason)) {return sentAgain(ctx, rec, reason);}
  throw new HttpError(401, "REFRESH_REVOKED", "refresh token was revoked");
}

export async function logout(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  const token = requireString(body, "refreshToken");
  const pushToken = typeof body.pushToken === "string" && body.pushToken ? body.pushToken : null;
  // A client that does not say which app it is (the Push app before this field) is the Push app.
  const app = body.app ?? "push";
  if (app !== "push" && app !== "push-bot") {throw new HttpError(400, "VALIDATION_ERROR", "unsupported app");}
  if (token) {
    const hash = await sha256Hex(token);
    await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
      for (const lock of [LOGOUT_OWNER, LOGOUT_BEFORE, LOGOUT_SENT]) {await query(q, lock, [hash]);}
      await query(q, LOGOUT, [hash, ctx.now.toISOString(), pushToken, app]);
    });
  }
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
      await query(q, CANCEL_JOBS_IN_COMPANY, [leaving, ctx.user.id, ctx.now.toISOString()]);
    }
    await query(q, CANCEL_OWN_JOBS, [ctx.user.id, ctx.now.toISOString()]);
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
