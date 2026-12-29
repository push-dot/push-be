import { isUnique, one, query } from "../db.ts";
import { FREE_MAIL } from "../free-mail.ts";
import { HttpError, asBool, data, fieldError, noContent } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { checkMailCode, emailOf, sendMailCode } from "./mail-code.ts";
import { codeOf } from "./phone-auth.ts";
import { notFound, readObject } from "./recruiting-shared.ts";

// A personal account proves where it works with a code sent to a company-domain mailbox (개인 기업 회원).
const PATH = "/api/v1/me/company-verification";
const SEND_PATH = "/api/v1/me/company-verification/email";
const VALID_MONTHS = 12;

/**
 * The company behind a verified domain: a business-verified company with an employer member whose login email
 * has that domain. Linked at read time, so a company that joins Push later links without a backfill. A domain
 * that matches more than one company links to none.
 */
const linkedCompanyName = (domain: string): string => `(SELECT min(lc.name)
      FROM companies lc JOIN company_members lm ON lm.company_id = lc.id JOIN users lu ON lu.id = lm.user_id
      WHERE lc.verified_at IS NOT NULL AND lc.deletion_requested_at IS NULL AND lu.is_employer
        AND split_part(lower(COALESCE(lu.email, '')), '@', 2) = ${domain}
      HAVING count(DISTINCT lc.id) = 1)`;

/** Joins the live (unexpired) verification of the user in userColumn as pcv. */
export const liveVerificationJoin = (userColumn: string): string =>
  `LEFT JOIN personal_company_verifications pcv ON pcv.user_id = ${userColumn} AND pcv.expires_at > now()`;

/** The badge company of pcv: null when there is no live verification, the owner hid the badge, or no company links. */
export const VERIFIED_COMPANY_NAME = `CASE WHEN pcv.show_badge THEN ${linkedCompanyName("pcv.email_domain")} END`;

const MINE = `SELECT v.email, v.email_domain, v.verified_at, v.expires_at, v.show_badge, ${linkedCompanyName("v.email_domain")} AS company_name
  FROM personal_company_verifications v WHERE v.user_id = $1`;
const HELD_BY_OTHER = "SELECT 1 FROM personal_company_verifications WHERE email = $1 AND user_id <> $2 AND expires_at > $3";
const DROP_EXPIRED_HOLDER = "DELETE FROM personal_company_verifications WHERE email = $1 AND user_id <> $2 AND expires_at <= $3";
const UPSERT = `INSERT INTO personal_company_verifications (user_id, email, email_domain, verified_at, expires_at, created_at)
  VALUES ($1, $2, $3, $4, $5, $4)
  ON CONFLICT (user_id) DO UPDATE SET email = EXCLUDED.email, email_domain = EXCLUDED.email_domain,
    verified_at = EXCLUDED.verified_at, expires_at = EXCLUDED.expires_at`;
const REMOVE = "DELETE FROM personal_company_verifications WHERE user_id = $1";
const SET_BADGE = "UPDATE personal_company_verifications SET show_badge = $2 WHERE user_id = $1 RETURNING user_id";

const personal = (ctx: Ctx): void => {
  if (ctx.user.accountType === "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "company verification is for personal accounts");}
};

const companyEmailOf = (value: unknown): string => {
  const email = emailOf(value);
  if (FREE_MAIL.has(email.split("@")[1])) {throw new HttpError(422, "FREE_MAIL_DOMAIN", "only a company mail can be verified", { field: "email" });}
  return email;
};

const emailInUse = (): HttpError => new HttpError(409, "EMAIL_IN_USE", "this email verifies another account");

const statusOf = async (ctx: Ctx) => {
  const row = await one(ctx.deps.query, MINE, [ctx.user.id]);
  if (!row) {return null;}
  return {
    email: String(row.email),
    emailDomain: String(row.email_domain),
    companyName: row.company_name === null || row.company_name === undefined ? null : String(row.company_name),
    verifiedAt: ts(row.verified_at),
    expiresAt: ts(row.expires_at),
    expired: Date.parse(String(row.expires_at)) <= ctx.now.getTime(),
    showBadge: asBool(row.show_badge),
  };
};

const getVerification = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  return data(200, await statusOf(ctx), ctx.rid);
};

const sendCode = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const email = companyEmailOf((await readObject(ctx.request)).email);
  if (await one(ctx.deps.query, HELD_BY_OTHER, [email, ctx.user.id, ctx.now.toISOString()])) {throw emailInUse();}
  return data(202, await sendMailCode(ctx, "COMPANY", email, { ko: "[Push] 회사 메일 인증 코드", en: "[Push] Your company email code" }), ctx.rid);
};

const verify = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const body = await readObject(ctx.request);
  const email = companyEmailOf(body.email);
  const code = codeOf(body);
  await checkMailCode(ctx, "COMPANY", email, code);
  const now = ctx.now.toISOString();
  const expires = new Date(ctx.now);
  expires.setUTCMonth(expires.getUTCMonth() + VALID_MONTHS);
  await query(ctx.deps.query, DROP_EXPIRED_HOLDER, [email, ctx.user.id, now]);
  try {
    await query(ctx.deps.query, UPSERT, [ctx.user.id, email, email.split("@")[1], now, expires.toISOString()]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    throw emailInUse();
  }
  return data(200, await statusOf(ctx), ctx.rid);
};

const setBadge = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const showBadge = (await readObject(ctx.request)).showBadge;
  if (typeof showBadge !== "boolean") {throw fieldError("showBadge", "must be a boolean");}
  if (!(await one(ctx.deps.query, SET_BADGE, [ctx.user.id, showBadge]))) {throw notFound();}
  return data(200, await statusOf(ctx), ctx.rid);
};

const remove = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  await query(ctx.deps.query, REMOVE, [ctx.user.id]);
  return noContent(ctx.rid);
};

export const dispatchCompanyVerification = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === SEND_PATH) {return method === "POST" ? sendCode(ctx) : null;}
  if (path !== PATH) {return null;}
  if (method === "GET") {return getVerification(ctx);}
  if (method === "POST") {return verify(ctx);}
  if (method === "PATCH") {return setBadge(ctx);}
  if (method === "DELETE") {return remove(ctx);}
  return null;
};
