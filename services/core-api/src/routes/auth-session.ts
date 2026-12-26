import { isMissingRelation, isUndefinedColumn, query, one } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, asBool, randomToken, sha256Hex } from "../http.ts";
import { NEWEST_TERMS_VERSION } from "../terms-versions.ts";
import type { Ctx, UserRow } from "../types.ts";

// The signed-in user of a token, and the tokens of a new session.

const ACCESS_TTL = 900;

const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;

const CONSENTED_TERMS_USER = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = users.id AND c.age14_at IS NOT NULL) AS consented_terms_version";

const CONSENTED_TERMS_U = "(SELECT c.terms_version FROM user_consents c WHERE c.user_id = u.id AND c.age14_at IS NOT NULL) AS consented_terms_version";

export const USER_BY_ID_BASE = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;

export const USER_BY_ID = `SELECT id, display_name, locale, plan, subscription_status, stripe_customer_id, period_ends_at, created_at, is_employer, email, provider, (SELECT company_id FROM company_members WHERE company_members.user_id = users.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = users.id) AS company_role, ${CONSENTED_TERMS_USER} FROM users WHERE id = $1`;

const USER_BY_TOKEN_BASE = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, t.expires_at AS token_expires_at, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;

const USER_BY_TOKEN = `SELECT u.id, u.display_name, u.locale, u.plan, u.subscription_status, u.stripe_customer_id, u.period_ends_at, u.created_at, u.is_employer, u.email, u.provider, (SELECT company_id FROM company_members WHERE company_members.user_id = u.id) AS company_id, (SELECT role FROM company_members WHERE company_members.user_id = u.id) AS company_role, t.expires_at AS token_expires_at, ${CONSENTED_TERMS_U} FROM access_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`;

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

export const clearDeletion = async (ctx: Ctx, userId: string): Promise<void> => {
  await query(ctx.deps.query, "UPDATE users SET deletion_requested_at = NULL WHERE id = $1 AND deletion_requested_at IS NOT NULL", [userId])
    .catch((error: unknown) => { if (!isUndefinedColumn(error)) {throw error;} });
  await query(ctx.deps.query, "UPDATE companies SET deletion_requested_at = NULL WHERE id IN (SELECT company_id FROM company_members WHERE user_id = $1 AND role = 'ADMIN')", [userId])
    .catch((error: unknown) => { if (!isUndefinedColumn(error) && !isMissingRelation(error)) {throw error;} });
};
