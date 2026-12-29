import { one, query } from "../db.ts";
import { HttpError, clientIp, fieldError, sha256Hex } from "../http.ts";
import { claimMail, lockMail, releaseMail } from "../mail/mail-limit.ts";
import type { MailLimit } from "../mail/mail-limit.ts";
import { createMailer } from "../mail/mailer.ts";
import { ts } from "../page.ts";
import { ipLimitKey } from "../ratelimit.ts";
import { langOf, requestLang, said } from "../reply-lang.ts";
import type { Text } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";

// A 6-digit code mailed to an address the caller types. Each purpose keeps its own cooldown and open code.
export type MailPurpose = "CONTACT" | "COMPANY" | "SIGNUP";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAIL_COOLDOWN_SEC = 60;
const MAIL_TTL_SEC = 600;
const MAIL_ATTEMPTS = 5;

// A signed-in person is counted over both kinds of code together; a signup by the caller's IP.
const PERSON_LIMITS: ReadonlyArray<MailLimit> = [
  { by: "owner", kinds: ["CONTACT", "COMPANY"], max: 10, hours: 1, reason: "MAIL_ACCOUNT" },
  { by: "owner", kinds: ["CONTACT", "COMPANY"], max: 20, hours: 24, reason: "MAIL_ACCOUNT" },
  { by: "address", kinds: ["CONTACT", "COMPANY"], max: 10, hours: 24, reason: "MAIL_ADDRESS" },
];
const SIGNUP_LIMITS: ReadonlyArray<MailLimit> = [
  { by: "address", kinds: ["SIGNUP"], max: 10, hours: 24, reason: "MAIL_ADDRESS" },
  { by: "owner", kinds: ["SIGNUP"], max: 60, hours: 1, reason: "MAIL_ACCOUNT" },
  { by: "owner", kinds: ["SIGNUP"], max: 200, hours: 24, reason: "MAIL_ACCOUNT" },
];

// A signup code has no account yet, so it belongs to the address; the others belong to the signed-in user.
const ownerOf = (ctx: Ctx, purpose: MailPurpose, email: string) =>
  purpose === "SIGNUP" ? { where: "user_id IS NULL AND email = $1", key: email, userId: null } : { where: "user_id = $1", key: ctx.user.id, userId: ctx.user.id };

const latestMail = (where: string) => `SELECT sent_at FROM contact_email_codes WHERE ${where} AND purpose = $2 ORDER BY sent_at DESC LIMIT 1`;
const consumeMailOpen = (where: string) => `UPDATE contact_email_codes SET consumed_at = $2 WHERE ${where} AND purpose = $3 AND consumed_at IS NULL`;
const INSERT_MAIL = "INSERT INTO contact_email_codes (id, user_id, email, code_hash, expires_at, attempts, sent_at, consumed_at, purpose) VALUES ($1,$2,$3,$4,$5,0,$6,NULL,$7)";
const FREE_COOLDOWN = "UPDATE contact_email_codes SET sent_at = $2 WHERE id = $1";
const activeMail = (where: string) => `SELECT id, email, code_hash, expires_at, attempts FROM contact_email_codes WHERE ${where} AND purpose = $2 AND consumed_at IS NULL ORDER BY sent_at DESC LIMIT 1`;
const TAKE_MAIL_ATTEMPT = "UPDATE contact_email_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2 AND consumed_at IS NULL RETURNING attempts";
const CONSUME_MAIL = "UPDATE contact_email_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING id";

export const emailOf = (value: unknown): string => {
  if (typeof value !== "string" || !EMAIL_RE.test(value.trim()) || value.trim().length > 254) {throw fieldError("email", "must be an email");}
  return value.trim().toLowerCase();
};

const six = (): string => {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, "0");
};

/**
 * Mails a new code and closes the older open one. 429 RATE_LIMITED inside the cooldown (details.retryAfterSec) or at
 * a mail limit (also retryAt and reason). The wait, the limits and the new code are read and written under one lock.
 */
export const sendMailCode = async (ctx: Ctx, purpose: MailPurpose, email: string, subject: Text, id: string = crypto.randomUUID()) => {
  const owner = ownerOf(ctx, purpose, email);
  const asker = purpose === "SIGNUP" ? await ipLimitKey(ctx.env.AI_SHARED_SECRET, clientIp(ctx.request)) : ctx.user.id;
  const code = six();
  const now = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + MAIL_TTL_SEC * 1000);
  const hash = await sha256Hex(`${id}:${code}`);
  const transaction = ctx.deps.transaction ?? ((work) => work(ctx.deps.query));
  const mailId = await transaction(async (q) => {
    await lockMail(q, `mail-code:${purpose}:${owner.key}`);
    const latest = await one(q, latestMail(owner.where), [owner.key, purpose]);
    if (latest?.sent_at !== null && latest?.sent_at !== undefined) {
      const wait = Math.ceil((Date.parse(String(latest.sent_at)) + MAIL_COOLDOWN_SEC * 1000 - ctx.now.getTime()) / 1000);
      if (wait > 0) {throw new HttpError(429, "RATE_LIMITED", "resend cooldown", { retryAfterSec: wait });}
    }
    const limits = purpose === "SIGNUP" ? SIGNUP_LIMITS : PERSON_LIMITS;
    const claimed = await claimMail(ctx, q, { kind: purpose, owner: asker, address: email, limits });
    await query(q, consumeMailOpen(owner.where), [owner.key, now, purpose]);
    await query(q, INSERT_MAIL, [id, owner.userId, email, hash, expires.toISOString(), now, purpose]);
    return claimed;
  });
  const mailer = ctx.deps.mailer ?? createMailer(ctx.env, ctx.deps);
  const lang = purpose === "SIGNUP" ? langOf(ctx.request.headers.get("accept-language"), null) : requestLang(ctx);
  const text = lang === "en" ? `Your code: ${code}\nEnter it within 10 minutes.` : `인증 코드: ${code}\n10분 안에 입력해 주세요.`;
  const html = lang === "en"
    ? `<p>Your code: <strong>${code}</strong></p><p>Enter it within 10 minutes.</p>`
    : `<p>인증 코드: <strong>${code}</strong></p><p>10분 안에 입력해 주세요.</p>`;
  await mailer.send({
    to: email,
    subject: said(subject, lang),
    text,
    html,
    idempotencyKey: id,
  }).catch(async (error: unknown) => {
    // A mail that did not go out must not hold back the next try.
    await query(ctx.deps.query, FREE_COOLDOWN, [id, new Date(ctx.now.getTime() - MAIL_COOLDOWN_SEC * 1000).toISOString()]);
    await releaseMail(ctx.deps.query, mailId);
    throw error;
  });
  return { cooldownSeconds: MAIL_COOLDOWN_SEC, expiresAt: ts(expires) };
};

export const consumeMailCode = async (ctx: Ctx, id: string): Promise<void> => {
  if (!(await one(ctx.deps.query, CONSUME_MAIL, [id, ctx.now.toISOString()]))) {
    throw new HttpError(400, "EMAIL_CODE_INVALID", "code is invalid");
  }
};

/** Checks the newest open code for this email and takes one attempt. Returns the code row id, still unconsumed. */
export const matchMailCode = async (ctx: Ctx, purpose: MailPurpose, email: string, code: string): Promise<string> => {
  const owner = ownerOf(ctx, purpose, email);
  const row = await one(ctx.deps.query, activeMail(owner.where), [owner.key, purpose]);
  if (!row || String(row.email) !== email) {throw new HttpError(400, "EMAIL_CODE_INVALID", "code is invalid");}
  if (Date.parse(String(row.expires_at)) <= ctx.now.getTime()) {
    await query(ctx.deps.query, CONSUME_MAIL, [String(row.id), ctx.now.toISOString()]);
    throw new HttpError(400, "EMAIL_CODE_EXPIRED", "code is expired");
  }
  const attempt = Number(row.attempts) < MAIL_ATTEMPTS ? await one(ctx.deps.query, TAKE_MAIL_ATTEMPT, [String(row.id), MAIL_ATTEMPTS]) : null;
  if (!attempt) {throw new HttpError(429, "RATE_LIMITED", "too many attempts", { reason: "TOO_MANY_ATTEMPTS", maxAttempts: MAIL_ATTEMPTS });}
  if (await sha256Hex(`${String(row.id)}:${code}`) !== String(row.code_hash)) {
    throw new HttpError(400, "EMAIL_CODE_INVALID", "code is invalid", { attemptsLeft: Math.max(0, MAIL_ATTEMPTS - Number(attempt.attempts)) });
  }
  return String(row.id);
};

/** Consumes the newest open code for this email and returns its id, or throws EMAIL_CODE_INVALID, EMAIL_CODE_EXPIRED or RATE_LIMITED. */
export const checkMailCode = async (ctx: Ctx, purpose: MailPurpose, email: string, code: string): Promise<string> => {
  const id = await matchMailCode(ctx, purpose, email, code);
  await consumeMailCode(ctx, id);
  return id;
};
