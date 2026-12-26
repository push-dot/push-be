import { FRESH_PATHS, hasStepBefore } from "../auth-cache.ts";
import { boundTransaction } from "../billing/credits.ts";
import { isLockTimeout, isMissingRelation, isUndefinedColumn, query, one } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, asBool, randomToken, sha256Hex } from "../http.ts";
import { SIGN_IN_REPEAT_MS } from "../sign-in-repeat.ts";
import { NEWEST_TERMS_VERSION } from "../terms-versions.ts";
import type { Ctx, UserRow } from "../types.ts";

// The signed-in user of a token, and the tokens of a new session.

const ACCESS_TTL = 900;

const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;

// True only while the column exists and is empty, so these reads also work before migration 0202.
const UNUSED = `to_jsonb(t) @> '{"first_used_at":null}' AS unused`;

const CONSENTED_TERMS_USER = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = users.id AND c.age14_at IS NOT NULL) AS consented_terms_version";

const CONSENTED_TERMS_U = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = u.id AND c.age14_at IS NOT NULL) AS consented_terms_version";

export const USER_BY_ID_BASE = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;

export const USER_BY_ID = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, (SELECT company_id FROM company_members WHERE company_members.user_id = users.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = users.id) AS company_role, deletion_canceled_at, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;

const USER_BY_TOKEN_BASE = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, t.expires_at AS token_expires_at, ${UNUSED}, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;

const USER_BY_TOKEN = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, (SELECT company_id FROM company_members WHERE company_members.user_id = u.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = u.id) AS company_role, t.expires_at AS token_expires_at, ${UNUSED}, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;

export const userBy = async (ctx: Omit<Ctx, "user">, sql: string, fallback: string, params: Array<unknown>): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
    return one(ctx.deps.query, fallback, params);
  }
};

const textOrNull = (value: unknown): string | null =>
  (value === null || value === undefined) || value === "" ? null : String(value);

// A row selected without the consent column (the base fallback, or a test double) has no gate to fail.
const termsVersionOf = (value: unknown): string | null => value === undefined ? NEWEST_TERMS_VERSION : textOrNull(value);

export function userFrom(row: Row): UserRow {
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

const FIRST_USE = "UPDATE access_tokens SET first_used_at = now() WHERE token_hash = $1 AND first_used_at IS NULL AND expires_at > now() RETURNING id";
const STILL_ALIVE = "SELECT expires_at > now() AS alive FROM access_tokens WHERE token_hash = $1";

/** Written before the request goes on: a pair whose access token was accepted is not replaced by a repeated refresh. */
const markFirstUse = async (q: Query, hash: string): Promise<void> => {
  if (await one(q, FIRST_USE, [hash])) {return;}
  // Ended or first used by another request since it was read.
  const token = await one(q, STILL_ALIVE, [hash]);
  if (!token) {throw new HttpError(401, "UNAUTHENTICATED", "invalid access token");}
  if (!asBool(token.alive)) {throw new HttpError(401, "TOKEN_EXPIRED", "access token expired");}
};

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
  const cached = reads && !FRESH_PATHS.has(ctx.url.pathname) ? cache?.get(hash, nowMs) : undefined;
  if (cached) {return { ...cached };}
  const row = await userBy(ctx, USER_BY_TOKEN, USER_BY_TOKEN_BASE, [hash]);
  if (!row) {throw new HttpError(401, "UNAUTHENTICATED", "invalid access token");}
  const expiresMs = Date.parse(String(row.token_expires_at));
  if (nowMs > expiresMs) {
    throw new HttpError(401, "TOKEN_EXPIRED", "access token expired");
  }
  if (asBool(row.unused)) {await markFirstUse(ctx.deps.query, hash);}
  const user = userFrom(row);
  if (!reads) {cache?.dropUser(user.id);}
  else if (!hasStepBefore(user, env, ctx.now)) {cache?.put(hash, user, nowMs, expiresMs);}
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

// The users row is locked for this one statement, so a change that ends sessions either comes first and nothing is
// written, or waits and then ends this session too.
const OWNER = "SELECT o.id FROM users o WHERE o.id = $2::uuid AND o.deletion_requested_at IS NULL AND ($10::text IS NULL OR o.password_hash = $10) FOR SHARE";
const ROTATED = "revoked AS (UPDATE refresh_tokens SET revoked_at = $5::timestamptz, revoked_reason = 'rotated' WHERE id = $11::uuid AND revoked_at IS NULL AND user_id IN (SELECT id FROM owner) RETURNING id), expired AS (UPDATE access_tokens SET expires_at = $5::timestamptz WHERE refresh_token_id IN (SELECT id FROM revoked))";
// The unused pair $12 ends, long past for a first use that waits on it, and the token $11 counts one more repeat.
const REPEATED = "ended AS (UPDATE refresh_tokens SET revoked_at = $5::timestamptz, revoked_reason = 'repeated' WHERE id = $12::uuid AND user_id IN (SELECT id FROM owner) RETURNING id), expired AS (UPDATE access_tokens SET expires_at = 'epoch' WHERE refresh_token_id IN (SELECT id FROM ended)), counted AS (UPDATE refresh_tokens SET repeats = repeats + 1 WHERE id = $11::uuid RETURNING id)";

type Before = { cte: string; from: string; replaces: boolean };
const insertSession = ({ cte, from, replaces }: Before): string => `WITH owner AS (${OWNER}), ${cte}
  rt AS (INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at, login_at${replaces ? ", replaces" : ""})
    SELECT $1::uuid, owner.id, $3, $4::timestamptz, NULL, $5::timestamptz, $9::timestamptz${replaces ? ", $11::uuid" : ""} FROM owner${from} RETURNING id)
  INSERT INTO access_tokens (id, user_id, token_hash, refresh_token_id, expires_at, created_at)
  SELECT $6::uuid, $2::uuid, $7, rt.id, $8::timestamptz, $5::timestamptz FROM rt`;

const SIGN_IN = insertSession({ cte: "", from: "", replaces: false });
const ROTATE = insertSession({ cte: `${ROTATED},`, from: ", revoked", replaces: true });
// Before migration 0202.
const ROTATE_BASE = insertSession({ cte: `${ROTATED},`, from: ", revoked", replaces: false });
const REPEAT = insertSession({ cte: `${REPEATED},`, from: ", ended, counted", replaces: true });

/** What must still hold when the session is written: the password that was checked, the refresh token it replaces. */
export type SessionOf = { loginAt?: string; passwordHash?: string; rotates?: string };

const newPair = async (ctx: Ctx, userId: string, of: SessionOf) => {
  const access = randomToken();
  const refresh = randomToken();
  const accessHash = await sha256Hex(access);
  const refreshHash = await sha256Hex(refresh);
  const refreshExp = new Date(ctx.now.getTime() + REFRESH_MS).toISOString();
  const accessExp = new Date(ctx.now.getTime() + ACCESS_TTL * 1000).toISOString();
  const created = ctx.now.toISOString();
  const params: Array<unknown> = [crypto.randomUUID(), userId, refreshHash, refreshExp, created, crypto.randomUUID(), accessHash, accessExp, of.loginAt ?? created, of.passwordHash ?? null];
  return { access, refresh, params };
};

const msOf = (value: unknown): number => Date.parse(value instanceof Date ? value.toISOString() : String(value));

const sessionOf = async (ctx: Ctx, userId: string, pair: { access: string; refresh: string }) => {
  const row = await userBy(ctx, USER_BY_ID, USER_BY_ID_BASE, [userId]);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  // Still true for a while, so a person who lost the first answer and signs in again sees it.
  const canceled = row.deletion_canceled_at;
  const restored = canceled !== null && canceled !== undefined && ctx.now.getTime() - msOf(canceled) < SIGN_IN_REPEAT_MS;
  return { tokens: sessionBody(pair.access, pair.refresh, userFrom(row)), restored };
};

const start = async (ctx: Ctx, userId: string, of: SessionOf) => {
  const pair = await newPair(ctx, userId, of);
  const write = async (): Promise<number> => {
    if (!of.rotates) {return (await query(ctx.deps.query, SIGN_IN, pair.params)).rowCount;}
    const params = [...pair.params, of.rotates];
    try {
      return (await query(ctx.deps.query, ROTATE, params)).rowCount;
    } catch (error) {
      if (!isUndefinedColumn(error)) {throw error;}
      return (await query(ctx.deps.query, ROTATE_BASE, params)).rowCount;
    }
  };
  return (await write()) === 0 ? null : sessionOf(ctx, userId, pair);
};

/** The answer of a sign-in; only this one says `restored`. Null as in issueIfStill. */
export async function signIn(ctx: Ctx, userId: string, of: SessionOf) {
  const session = await start(ctx, userId, of);
  return session && { ...session.tokens, restored: session.restored };
}

/** The tokens of a refresh. Null when the account is marked for deletion, or what `of` names no longer holds. */
export async function issueIfStill(ctx: Ctx, userId: string, of: SessionOf) {
  return (await start(ctx, userId, of))?.tokens ?? null;
}

const REPEAT_MS = 24 * 60 * 60 * 1000;
const REPEATS = 3;

// Lock order: the users row, the sent token, then the pair that replaced it.
const REPEAT_OWNER = "SELECT id FROM users WHERE id = $1 AND deletion_requested_at IS NULL FOR SHARE";
const SENT = "SELECT t.revoked_reason, t.revoked_at, t.login_at, to_jsonb(t) ->> 'repeats' AS repeats FROM refresh_tokens t WHERE t.id = $1 FOR UPDATE";
const PRESENT = "SELECT t.id, t.expires_at FROM refresh_tokens t WHERE t.user_id = $1 AND t.revoked_at IS NULL AND to_jsonb(t) ->> 'replaces' = $2 FOR UPDATE";
const PRESENT_ACCESS = `SELECT ${UNUSED} FROM access_tokens t WHERE t.refresh_token_id = $1 FOR UPDATE`;

const replaceUnused = async (ctx: Ctx, q: Query, userId: string, sentId: string) => {
  await boundTransaction(q, "3s");
  if (!(await one(q, REPEAT_OWNER, [userId]))) {return null;}
  const sent = await one(q, SENT, [sentId]);
  const now = ctx.now.getTime();
  if (sent?.revoked_reason !== "rotated" || now - msOf(sent.revoked_at) > REPEAT_MS || Number(sent.repeats) >= REPEATS) {return null;}
  const present = await one(q, PRESENT, [userId, sentId]);
  if (!present || now > msOf(present.expires_at)) {return null;}
  const access = await query(q, PRESENT_ACCESS, [present.id]);
  if (access.rows.length === 0 || !access.rows.every((row) => asBool(row.unused))) {return null;}
  const loginAt = (sent.login_at === null || sent.login_at === undefined) ? undefined : new Date(msOf(sent.login_at)).toISOString();
  const pair = await newPair(ctx, userId, { loginAt });
  if ((await query(q, REPEAT, [...pair.params, sentId, present.id])).rowCount === 0) {return null;}
  return { pair, number: Number(sent.repeats) + 1 };
};

/** A fresh pair for a rotated token sent again, while the pair that replaced it was never used; otherwise null. */
export async function repeatRotated(ctx: Ctx, userId: string, sentId: string) {
  const run = ctx.deps.transaction ?? (<T,>(work: (q: Query) => Promise<T>): Promise<T> => work(ctx.deps.query));
  let repeated: Awaited<ReturnType<typeof replaceUnused>>;
  try {
    repeated = await run((q) => replaceUnused(ctx, q, userId, sentId));
  } catch (error) {
    // Nothing was written; the client retries.
    if (isLockTimeout(error)) {throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: 1 });}
    throw error;
  }
  if (!repeated) {return null;}
  console.warn(`refresh repeated: unused pair replaced (repeat ${repeated.number})`);
  return (await sessionOf(ctx, userId, repeated.pair)).tokens;
}

export async function issue(ctx: Ctx, userId: string) {
  const session = await signIn(ctx, userId, {});
  if (!session) {throw new HttpError(401, "UNAUTHENTICATED", "sign in again");}
  return session;
}

export const clearDeletion = async (ctx: Ctx, userId: string): Promise<void> => {
  await query(ctx.deps.query, "UPDATE users SET deletion_requested_at = NULL, deletion_canceled_at = $2 WHERE id = $1 AND deletion_requested_at IS NOT NULL", [userId, ctx.now.toISOString()])
    .catch((error: unknown) => { if (!isUndefinedColumn(error)) {throw error;} });
  await query(ctx.deps.query, "UPDATE companies SET deletion_requested_at = NULL WHERE id IN (SELECT company_id FROM company_members WHERE user_id = $1 AND role = 'ADMIN')", [userId])
    .catch((error: unknown) => { if (!isUndefinedColumn(error) && !isMissingRelation(error)) {throw error;} });
};
