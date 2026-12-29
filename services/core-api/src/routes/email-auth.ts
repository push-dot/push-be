import { isUnique, one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { requireCompanyMail } from "../free-mail.ts";
import { HttpError, clientIp, asBool, data, fieldError, noContent, randomToken, sha256Hex } from "../http.ts";
import { claimMail, releaseMail } from "../mail/mail-limit.ts";
import type { MailLimit } from "../mail/mail-limit.ts";
import { createMailer } from '../mail/mailer.ts';
import type { Mailer } from '../mail/mailer.ts';
import { hashPassword, verifyPassword } from "../mail/password.ts";
import { allow, ipLimitKey } from "../ratelimit.ts";
import { noteSignup } from "../signup-risk.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { requestLang } from "../reply-lang.ts";
import { finishSignInStep } from "../sign-in-repeat.ts";
import { revokeAll } from "./auth.ts";
import { COMMON_PASSWORDS } from "../mail/common-passwords.ts";
import { TERMS_VERSION, agreedTermsVersion } from "../terms-versions.ts";
import { SIGNUP_COLUMNS, createEmployer, dispatchEmployerSignup, missingStep } from "./employer-signup.ts";
import { consumeMailCode, matchMailCode, sendMailCode } from "./mail-code.ts";
import { codeOf } from "./phone-auth.ts";
import { readObject } from "./recruiting-shared.ts";
import { clearDeletion, issue, signIn } from "./auth-session.ts";
import { emailTaken } from "./social-sign-in.ts";

const HOUR_MS = 60 * 60 * 1000;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const LOGIN_PER_MINUTE = 10;
const LOGIN_PER_HOUR = 30;
const LOGIN_IP_PER_MINUTE = 20;
const MAIL_PER_MINUTE = 3;
const SIGNUP_IP_PER_MINUTE = 10;
const SIGNUP_CODE_IP_PER_MINUTE = 20;
const RESET_LIMITS: ReadonlyArray<MailLimit> = [{ by: "address", kinds: ["RESET"], max: 5, hours: 1, reason: "MAIL_ADDRESS" }];
const SIGNUP_CODE_SUBJECT = { ko: "[Push] 이메일 인증 코드", en: "[Push] Your email code" };

let decoy: string | null = null;
const decoyHash = async (): Promise<string> => (decoy ??= await hashPassword(crypto.randomUUID()));

export const limitEmail = async (ctx: Ctx, kind: "login" | "login-h" | "login-ip" | "mail" | "signup-ip" | "signup-code-ip" | "signup-invite-ip", email: string, limit: number, windowMinutes = 1): Promise<void> => {
  if (!(await allow(ctx.deps.query, kind, email, limit, ctx.now.getTime(), 1, windowMinutes))) {
    throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: windowMinutes * 60 });
  }
};

export const requireString = (body: JsonObject, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || !value) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return value;
};

const requireEmail = (value: unknown): string => {
  if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
    throw fieldError("email", "must be an email");
  }
  return value.trim().toLowerCase();
};

export const requirePassword = (value: unknown): string => {
  const length = typeof value === "string" ? Array.from(value).length : 0;
  if (typeof value !== "string" || length < PASSWORD_MIN || length > PASSWORD_MAX) {
    throw fieldError("password", "must be 8 to 128 characters");
  }
  if (value.trim() === "" || COMMON_PASSWORDS.has(value.toLowerCase())) {throw new HttpError(400, "PASSWORD_COMMON", "password is too common", { field: "password" });}
  return value;
};

/** Refuses the account's address, or the part before the @, as its password. */
export const refuseEmailAsPassword = (password: string, email: string): void => {
  const address = email.toLowerCase();
  if ([address, address.split("@")[0]].includes(password.toLowerCase())) {
    throw new HttpError(400, "PASSWORD_IS_EMAIL", "password is the email address", { field: "password" });
  }
};

export const requireDisplayName = (value: unknown): string => {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value.trim()).length > 80) {
    throw fieldError("displayName", "must be 1 to 80 characters");
  }
  return value.trim();
};

const requireAccountType = (value: unknown): "EMPLOYER" => {
  if (value !== "EMPLOYER") {throw fieldError("accountType", "must be EMPLOYER");}
  return "EMPLOYER";
};

// The agreement record (약관·처리방침) needs the client to say yes; a missing box is not a yes.
export const requireAgreedTerms = (ctx: Ctx, body: JsonObject): string => {
  if (body.agreeTerms !== true) {throw fieldError("agreeTerms", "must be true");}
  const termsVersion = agreedTermsVersion(body.termsVersion, ctx.env, ctx.now);
  if (termsVersion === null) {throw fieldError("termsVersion", "is not a version that can be agreed to now");}
  return termsVersion;
};

const mailerOf = (ctx: Ctx): Mailer => ctx.deps.mailer ?? createMailer(ctx.env, ctx.deps);

const originOf = (ctx: Ctx): string => (ctx.env.APP_WEB_ORIGIN || "http://localhost:5174").replace(/\/$/, "");

const sendResetLink = async (ctx: Ctx, to: string, token: string): Promise<void> => {
  const url = `${originOf(ctx)}/auth/reset?token=${encodeURIComponent(token)}`;
  const lang = requestLang(ctx);
  const text = lang === "en"
    ? `Open the link below to reset your password.\n${url}\n\nIf you didn't ask for this, you can ignore this email.`
    : `비밀번호를 다시 설정하려면 아래 링크를 열어 주세요.\n${url}\n\n요청하지 않았다면 이 메일은 무시해도 돼요.`;
  const html = lang === "en"
    ? `<p>Open the link below to reset your password.</p><p><a href="${url}">${url}</a></p><p>If you didn't ask for this, you can ignore this email.</p>`
    : `<p>비밀번호를 다시 설정하려면 아래 링크를 열어 주세요.</p><p><a href="${url}">${url}</a></p><p>요청하지 않았다면 이 메일은 무시해도 돼요.</p>`;
  const subject = lang === "en" ? "[Push] Reset your password" : "[Push] 비밀번호 재설정";
  await mailerOf(ctx).send({ to, subject, text, html, idempotencyKey: await sha256Hex(token) });
};

// Issuing a link revokes the owner's unused links of the same kind, so only the newest one works.
const ISSUE_EMAIL_TOKEN = "WITH revoked AS (DELETE FROM email_tokens WHERE kind = $4 AND used_at IS NULL AND (user_id = $2 OR signup_id = $3)) INSERT INTO email_tokens (id, user_id, signup_id, kind, token_hash, expires_at, used_at) VALUES ($1,$2,$3,$4,$5,$6,NULL)";

export const issueEmailToken = async (ctx: Ctx, kind: "VERIFY" | "RESET", userId: string | null, signupId: string | null): Promise<string> => {
  const token = randomToken();
  const hash = await sha256Hex(token);
  const expires = new Date(ctx.now.getTime() + (kind === "VERIFY" ? 24 * HOUR_MS : HOUR_MS)).toISOString();
  await query(ctx.deps.query, ISSUE_EMAIL_TOKEN, [crypto.randomUUID(), userId, signupId, kind, hash, expires]);
  return token;
};

const consumeToken = async (ctx: Ctx, id: string): Promise<boolean> => {
  const row = await one(ctx.deps.query,
    "UPDATE email_tokens SET used_at = $2 WHERE id = $1 AND used_at IS NULL RETURNING id",
    [id, ctx.now.toISOString()]);
  return Boolean(row);
};

const fresh = (row: Row, now: Date): boolean =>
  (row.used_at === null || row.used_at === undefined) && now.getTime() <= Date.parse(String(row.expires_at));

// A token that exists, is unused and is past expiry is 410 with the account email; anything else unusable stays 401.
const requireFresh = async (row: Row | null, now: Date, emailOf: (row: Row) => Promise<string>): Promise<Row> => {
  if (row && fresh(row, now)) {return row;}
  if (row && (row.used_at === null || row.used_at === undefined)) {throw new HttpError(410, "TOKEN_EXPIRED", "token expired", { email: await emailOf(row) });}
  throw new HttpError(401, "UNAUTHENTICATED", "invalid token");
};

const RESET_TOKEN = "SELECT id, user_id, expires_at, used_at FROM email_tokens WHERE token_hash = $1 AND kind = 'RESET'";

const resetRow = async (ctx: Ctx, token: string): Promise<Row> => {
  const row = await one(ctx.deps.query, RESET_TOKEN, [await sha256Hex(token)]);
  if ((row?.user_id === null || row?.user_id === undefined)) {throw new HttpError(401, "UNAUTHENTICATED", "invalid token");}
  return requireFresh(row, ctx.now, async (r) => {
    const user = await one(ctx.deps.query, "SELECT email FROM users WHERE id = $1", [String(r.user_id)]);
    return String(user?.email ?? "");
  });
};

// The password is chosen at verify (0067), by whoever read the mailed code. Each attempt is its own row (0066),
// and its code row (0084) shares its id, so a code only ever opens the signup that mailed it.
const INSERT_SIGNUP = "INSERT INTO email_signups (id, email, is_employer, display_name, consent_reference, created_at, terms_version) VALUES ($1,$2,$3,$4,$5,$6,$7)";

const signup = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const email = requireEmail(body.email);
  const accountType = requireAccountType(body.accountType);
  requireCompanyMail(email);
  const displayName = requireDisplayName(body.displayName);
  const termsVersion = requireAgreedTerms(ctx, body);
  // Reference data is a personal feature; employer accounts never opt in.
  const consent = false;
  await limitEmail(ctx, "signup-ip", await ipLimitKey(ctx.env.AI_SHARED_SECRET, clientIp(ctx.request)), SIGNUP_IP_PER_MINUTE);
  await limitEmail(ctx, "mail", email, MAIL_PER_MINUTE);
  const existing = await one(ctx.deps.query, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
  if (existing) {throw emailTaken(existing);}
  const now = ctx.now.toISOString();
  const id = crypto.randomUUID();
  // The code goes out first, so a resend inside the 60 s cooldown (429) leaves no signup row behind.
  const sent = await sendMailCode(ctx, "SIGNUP", email, SIGNUP_CODE_SUBJECT, id);
  const values = [id, email, accountType === "EMPLOYER", displayName, consent, now, termsVersion];
  await query(ctx.deps.query, INSERT_SIGNUP, values).catch(async (error: unknown) => {
    // shortcut: a database without 0066 still has email_signups_email_key; the old replace keeps signup working there. Drop after production runs 0066.
    if (!isUnique(error)) {throw error;}
    await query(ctx.deps.query, "DELETE FROM email_signups WHERE lower(email) = lower($1)", [email]);
    await query(ctx.deps.query, INSERT_SIGNUP, values);
  });
  return data(202, sent, ctx.rid);
};

// A right code is spent and traded for a single-use VERIFY token that carries the rest of the wizard.
const checkSignupCode = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const email = requireEmail(body.email);
  const code = codeOf(body);
  await limitEmail(ctx, "signup-code-ip", await ipLimitKey(ctx.env.AI_SHARED_SECRET, clientIp(ctx.request)), SIGNUP_CODE_IP_PER_MINUTE);
  const id = await matchMailCode(ctx, "SIGNUP", email, code);
  const { token } = await finishSignInStep(ctx, async (inner) => {
    await consumeMailCode(inner, id);
    const pending = await one(inner.deps.query, "SELECT id FROM email_signups WHERE id = $1::uuid", [id]);
    if (!pending) {throw new HttpError(400, "EMAIL_CODE_INVALID", "code is invalid");}
    const existing = await one(inner.deps.query, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
    if (existing) {throw emailTaken(existing);}
    await query(inner.deps.query, "UPDATE email_signups SET email_verified_at = $2 WHERE id = $1", [id, inner.now.toISOString()]);
    return { signupId: id, token: await issueEmailToken(inner, "VERIFY", null, id) };
  });
  return data(200, { token }, ctx.rid);
};

// A link mailed before codes: the account alone. `outside` reads after a failed insert, which a transaction cannot.
const createByLink = async (ctx: Ctx, row: Row, passwordHash: string, outside: Query): Promise<string> => {
  const email = String(row.email).toLowerCase();
  const existing = await one(ctx.deps.query, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
  if (existing) {throw emailTaken(existing);}
  const userId = crypto.randomUUID();
  const now = ctx.now.toISOString();
  const employer = asBool(row.is_employer);
  try {
    await query(ctx.deps.query,
      "INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      [userId, "email", email, String(row.display_name), "ko", now, email, now, employer, passwordHash]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    const taken = await one(outside, "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)", [email]);
    if (taken) {throw emailTaken(taken);}
    throw error;
  }
  await Promise.all([
    // agreeTerms: true means 만 14세 이상 + 이용약관 + 개인정보 처리방침, and the signup request (its created_at) is when.
    // user_consents_terms_chk wants all four of terms_version and the three timestamps, or none.
    query(ctx.deps.query,
      "INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,$3,$4,$5::timestamptz,$5::timestamptz,$5::timestamptz)",
      [userId, false, now, row.terms_version ?? TERMS_VERSION, row.created_at]),
    query(ctx.deps.query, "DELETE FROM email_signups WHERE lower(email) = lower($1)", [email]),
  ]);
  return userId;
};

// The token is the one /signup/code returns, once the business and phone steps are done; that creates the
// EMPLOYER user with its verified company as ADMIN. A link mailed before codes (good for 24 h) still creates
// the account alone, and that employer verifies the business afterwards from inside (POST /companies/verify).
const verify = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const token = requireString(body, "token");
  // A wrong password is refused before the link is spent, so the person can type it again.
  // shortcut: a signup row made before 0067 still holds its own hash and verifies without a password; drop that branch 24 hours after 0067 runs in production.
  const chosen = body.password === undefined ? null : requirePassword(body.password);
  const hash = await sha256Hex(token);
  const found = await one(ctx.deps.query,
    `SELECT t.id, t.used_at, t.expires_at, t.signup_id, ${SIGNUP_COLUMNS} FROM email_tokens t JOIN email_signups s ON s.id = t.signup_id WHERE t.token_hash = $1 AND t.kind = 'VERIFY'`,
    [hash]);
  const row = await requireFresh(found, ctx.now, async (r) => String(r.email).toLowerCase());
  if (chosen === null && (row.password_hash === null || row.password_hash === undefined)) {throw fieldError("password", "must be 8 to 128 characters");}
  const wizard = row.email_verified_at !== null && row.email_verified_at !== undefined;
  const missing = wizard ? missingStep(row) : null;
  if (missing) {throw new HttpError(409, "SIGNUP_STEP_REQUIRED", "an earlier signup step is not done", { step: missing });}
  if (chosen !== null) {refuseEmailAsPassword(chosen, String(row.email));}
  const passwordHash = chosen === null ? String(row.password_hash) : await hashPassword(chosen);
  const email = String(row.email).toLowerCase();
  const { userId } = await finishSignInStep(ctx, async (inner) => {
    if (!(await consumeToken(inner, String(row.id)))) {throw new HttpError(401, "UNAUTHENTICATED", "invalid token");}
    if (wizard) {
      const employerId = await createEmployer(inner, row, passwordHash, ctx.deps.query);
      await query(inner.deps.query, "DELETE FROM email_signups WHERE lower(email) = lower($1)", [email]);
      return { userId: employerId };
    }
    return { userId: await createByLink(inner, row, passwordHash, ctx.deps.query) };
  });
  // Best effort and outside the transaction: it must not undo the account.
  if (!wizard) {await noteSignup(ctx, userId, email);}
  return data(200, await issue(ctx, userId), ctx.rid);
};

const login = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const email = requireEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  const address = clientIp(ctx.request);
  const ip = await ipLimitKey(ctx.env.AI_SHARED_SECRET, address);
  const pair = await ipLimitKey(ctx.env.AI_SHARED_SECRET, `${address}|${email}`);
  await limitEmail(ctx, "login-ip", ip, LOGIN_IP_PER_MINUTE);
  await limitEmail(ctx, "login", pair, LOGIN_PER_MINUTE);
  await limitEmail(ctx, "login-h", pair, LOGIN_PER_HOUR, 60);
  const user = await one(ctx.deps.query,
    "SELECT id, password_hash, email_verified_at, is_employer FROM users WHERE lower(email) = lower($1)",
    [email]);
  const pending = user ? null : await one(ctx.deps.query, "SELECT password_hash FROM email_signups WHERE lower(email) = lower($1) ORDER BY created_at DESC LIMIT 1", [email]);
  const source = user ?? pending;
  const stored = (source?.password_hash === null || source?.password_hash === undefined) ? "" : String(source.password_hash);
  if (!(await verifyPassword(password, stored || await decoyHash())) || !stored) {
    throw new HttpError(401, "INVALID_CREDENTIALS", "invalid credentials");
  }
  if (!user || (user.email_verified_at === null || user.email_verified_at === undefined)) {throw new HttpError(403, "EMAIL_NOT_VERIFIED", "email is not verified");}
  await clearDeletion(ctx, String(user.id));
  const session = await signIn(ctx, String(user.id), { passwordHash: stored });
  if (!session) {throw new HttpError(401, "INVALID_CREDENTIALS", "invalid credentials");}
  return data(200, session, ctx.rid);
};

const requestReset = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const email = requireEmail(body.email);
  await limitEmail(ctx, "mail", email, MAIL_PER_MINUTE);
  // Counted before the account is looked up, so an address answers the same with or without one.
  const transaction = ctx.deps.transaction ?? ((work) => work(ctx.deps.query));
  const mailId = await transaction((q) => claimMail(ctx, q, { kind: "RESET", owner: null, address: email, limits: RESET_LIMITS }));
  const user = await one(ctx.deps.query, "SELECT id FROM users WHERE lower(email) = lower($1)", [email]);
  if (user) {
    const token = await issueEmailToken(ctx, "RESET", String(user.id), null);
    await sendResetLink(ctx, email, token).catch(async (error: unknown) => {
      await releaseMail(ctx.deps.query, mailId);
      throw error;
    });
  }
  return data(202, { accepted: true }, ctx.rid);
};

const confirmReset = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const token = requireString(body, "token");
  const password = requirePassword(body.password);
  const row = await resetRow(ctx, token);
  const userId = String(row.user_id);
  const user = await one(ctx.deps.query, "SELECT email FROM users WHERE id = $1", [userId]);
  refuseEmailAsPassword(password, String(user?.email ?? ""));
  const passwordHash = await hashPassword(password);
  const change = async (inner: Ctx) => {
    if (!(await consumeToken(inner, String(row.id)))) {throw new HttpError(401, "UNAUTHENTICATED", "invalid token");}
    await query(inner.deps.query, "UPDATE users SET password_hash = $2 WHERE id = $1", [userId, passwordHash]);
    await revokeAll(inner, userId, "password_reset");
    return { userId };
  };
  // One transaction: the user's row stays locked until the sessions are ended, so none is written in between.
  const { transaction } = ctx.deps;
  if (ctx.repeat || !transaction) {await finishSignInStep(ctx, change);}
  else {await transaction((q) => change({ ...ctx, deps: { ...ctx.deps, query: q } }));}
  return noContent(ctx.rid);
};

const checkReset = async (ctx: Ctx, token: string): Promise<Response> => {
  const row = await resetRow(ctx, token);
  const user = await one(ctx.deps.query, "SELECT email FROM users WHERE id = $1", [String(row.user_id)]);
  return data(200, { email: String(user?.email ?? "") }, ctx.rid);
};

const RESET_PEEK = /^\/api\/v1\/auth\/email\/password-reset\/([A-Za-z0-9_-]+)$/;

export const dispatchEmailAuth = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method === "GET") {
    const peek = path.match(RESET_PEEK);
    return peek ? checkReset(ctx, peek[1]) : null;
  }
  if (ctx.request.method !== "POST") {return null;}
  if (path === "/api/v1/auth/email/signup") {return signup(ctx);}
  if (path === "/api/v1/auth/email/signup/code") {return checkSignupCode(ctx);}
  if (path === "/api/v1/auth/email/verify") {return verify(ctx);}
  if (path === "/api/v1/auth/email/login") {return login(ctx);}
  if (path === "/api/v1/auth/email/password-reset") {return requestReset(ctx);}
  if (path === "/api/v1/auth/email/password-reset/confirm") {return confirmReset(ctx);}
  return dispatchEmployerSignup(ctx, path);
};
