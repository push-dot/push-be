import { isUnique, one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, clientIp, data, sha256Hex } from "../http.ts";
import { allow, ipLimitKey } from "../ratelimit.ts";
import type { Ctx } from "../types.ts";
import { finishSignInStep } from "../sign-in-repeat.ts";
import { checkBusiness, readBusiness } from "./company-business.ts";
import { TERMS_VERSION } from "../terms-versions.ts";
import { checkPhoneCode, codeOf, consumePhoneCode, phoneOf, sendPhoneCode } from "./phone-auth.ts";
import { readObject } from "./recruiting-shared.ts";
import { emailTaken } from "./social-sign-in.ts";

// The employer wizard after the mail code: business check, then the representative's phone, then the password.
// Each step is kept on the pending email_signups row (0084), so the client cannot skip or replay one in another order.
// The token is the single-use VERIFY token POST /auth/email/signup/code returned; POST /auth/email/verify spends it.
const BUSINESS_PATH = "/api/v1/auth/email/signup/business";
const PHONE_SEND_PATH = "/api/v1/auth/email/signup/phone/send";
const PHONE_PATH = "/api/v1/auth/email/signup/phone";
const STEPS_PER_MINUTE = 10;

export const SIGNUP_COLUMNS = "s.email, s.password_hash, s.is_employer, s.display_name, s.consent_reference, s.created_at, s.terms_version, s.email_verified_at, s.b_no, s.company_name, s.legal_name, s.representative_name, s.business_verified_at, s.phone, s.phone_verified_at";
const BY_TICKET = `SELECT t.id, t.used_at, t.expires_at, t.signup_id, ${SIGNUP_COLUMNS} FROM email_tokens t JOIN email_signups s ON s.id = t.signup_id WHERE t.token_hash = $1 AND t.kind = 'VERIFY'`;
const COMPANY_BY_BNO = "SELECT id FROM companies WHERE b_no = $1";
const USER_BY_EMAIL = "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)";
const SET_BUSINESS = "UPDATE email_signups SET b_no = $2, company_name = $3, legal_name = $4, representative_name = $5, business_verified_at = $6 WHERE id = $1";
const SET_PHONE = "UPDATE email_signups SET phone = $2, phone_verified_at = NULL WHERE id = $1";
const PHONE_DONE = "UPDATE email_signups SET phone_verified_at = $2 WHERE id = $1 AND phone = $3";

// One statement, so the account never exists without its verified company and ADMIN membership.
const CREATE_EMPLOYER = `WITH u AS (
    INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash, phone)
    VALUES ($1, 'email', $2, $3, 'ko', $4, $2, $4, true, $5, $6) RETURNING id
  ), c AS (
    INSERT INTO companies (id, b_no, name, verified_at, plan, created_at, legal_name, representative_name)
    VALUES ($7, $8, $9, $4, NULL, $4, $10, $11) RETURNING id
  ), m AS (
    INSERT INTO company_members (company_id, user_id, role, created_at) SELECT c.id, u.id, 'ADMIN', $4 FROM c, u RETURNING user_id
  )
  INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at)
  SELECT m.user_id, $12, $4, $13, $14::timestamptz, $14::timestamptz, $14::timestamptz FROM m RETURNING user_id`;

const set = (value: unknown): boolean => value !== null && value !== undefined;

const stepRequired = (step: "BUSINESS" | "PHONE"): HttpError =>
  new HttpError(409, "SIGNUP_STEP_REQUIRED", "an earlier signup step is not done", { step });

/** The step still missing before the password, or null when the row is ready. */
export const missingStep = (row: Row): "BUSINESS" | "PHONE" | null => {
  if (!set(row.business_verified_at)) {return "BUSINESS";}
  return set(row.phone_verified_at) ? null : "PHONE";
};

const limit = async (ctx: Ctx, kind: string): Promise<void> => {
  if (!(await allow(ctx.deps.query, kind, await ipLimitKey(ctx.env.AI_SHARED_SECRET, clientIp(ctx.request)), STEPS_PER_MINUTE, ctx.now.getTime()))) {
    throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: 60 });
  }
};

// Unknown, used or link-era tokens are 401; an unused one past expiry is 410 with the signup email.
const ticketOf = async (ctx: Ctx, token: unknown): Promise<Row> => {
  if (typeof token !== "string" || !token) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "token" });}
  const row = await one(ctx.deps.query, BY_TICKET, [await sha256Hex(token)]);
  if (!row || set(row.used_at) || !set(row.email_verified_at)) {throw new HttpError(401, "UNAUTHENTICATED", "invalid token");}
  if (ctx.now.getTime() > Date.parse(String(row.expires_at))) {throw new HttpError(410, "TOKEN_EXPIRED", "token expired", { email: String(row.email).toLowerCase() });}
  return row;
};

const verifyBusiness = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const row = await ticketOf(ctx, body.token);
  const business = readBusiness(body);
  await limit(ctx, "signup-business-ip");
  if (await one(ctx.deps.query, COMPANY_BY_BNO, [business.bNo])) {throw new HttpError(409, "COMPANY_EXISTS", "company already exists");}
  await checkBusiness(ctx, business);
  await query(ctx.deps.query, SET_BUSINESS, [String(row.signup_id), business.bNo, business.bNm, business.legalName, business.pNm, ctx.now.toISOString()]);
  return data(200, { bNo: business.bNo, name: business.bNm, legalName: business.legalName }, ctx.rid);
};

const sendPhone = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const row = await ticketOf(ctx, body.token);
  const phone = phoneOf(body);
  if (missingStep(row) === "BUSINESS") {throw stepRequired("BUSINESS");}
  await limit(ctx, "signup-phone-ip");
  const sent = await sendPhoneCode(ctx, phone);
  await query(ctx.deps.query, SET_PHONE, [String(row.signup_id), phone]);
  return data(202, sent, ctx.rid);
};

const verifyPhone = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const row = await ticketOf(ctx, body.token);
  const phone = phoneOf(body);
  const code = codeOf(body);
  if (missingStep(row) === "BUSINESS") {throw stepRequired("BUSINESS");}
  if (!set(row.phone)) {throw stepRequired("PHONE");}
  if (String(row.phone) !== phone) {throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid");}
  const codeId = await checkPhoneCode(ctx, phone, code);
  await finishSignInStep(ctx, async (inner) => {
    await consumePhoneCode(inner, codeId);
    await query(inner.deps.query, PHONE_DONE, [String(row.signup_id), inner.now.toISOString(), phone]);
    return {};
  });
  return data(200, { phone }, ctx.rid);
};

/** Creates the EMPLOYER user, its verified company and the ADMIN membership from a finished signup row. Returns the user id.
 * `outside` reads after a failed insert, which a transaction cannot. */
export const createEmployer = async (ctx: Ctx, row: Row, passwordHash: string, outside: Query = ctx.deps.query): Promise<string> => {
  const userId = crypto.randomUUID();
  const email = String(row.email).toLowerCase();
  const now = ctx.now.toISOString();
  try {
    await query(ctx.deps.query, CREATE_EMPLOYER, [
      userId, email, String(row.display_name), now, passwordHash, String(row.phone),
      crypto.randomUUID(), String(row.b_no), String(row.company_name), row.legal_name ?? null, row.representative_name ?? null,
      false, row.terms_version ?? TERMS_VERSION, row.created_at,
    ]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    const user = await one(outside, USER_BY_EMAIL, [email]);
    if (user) {throw emailTaken(user);}
    if (await one(outside, COMPANY_BY_BNO, [String(row.b_no)])) {throw new HttpError(409, "COMPANY_EXISTS", "company already exists");}
    throw error;
  }
  return userId;
};

export const dispatchEmployerSignup = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === BUSINESS_PATH) {return verifyBusiness(ctx);}
  if (path === PHONE_SEND_PATH) {return sendPhone(ctx);}
  if (path === PHONE_PATH) {return verifyPhone(ctx);}
  return null;
};
