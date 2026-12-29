import { isReviewLogin, isReviewPhone } from "../bot-access.ts";
import { isUnique, one, query } from "../db.ts";
import { HttpError, clientIp, data, fieldError, rateLimited, sha256Hex } from "../http.ts";
import { ts } from "../page.ts";
import { allow, ipLimitKey } from "../ratelimit.ts";
import { langOf } from "../reply-lang.ts";
import { createSmsSender, smsConfigured, smsText } from "../sms/sender.ts";
import { noteSignup } from "../signup-risk.ts";
import { isMadeUpPhone, keepTestMail, keepsTestMail } from "../mail/test-mail.ts";
import type { Ctx, UserRow } from "../types.ts";
import { finishSignInStep } from "../sign-in-repeat.ts";
import { readObject } from "./recruiting-shared.ts";
import { accountName } from "./provider-profile.ts";
import { profilePublicOf, withProfileChoice } from "./profile-choice.ts";
import { signedInState } from "./signed-in-state.ts";
import { clearDeletion, issue, resolveUser } from "./auth-session.ts";

type Body = Awaited<ReturnType<typeof readObject>>;
type Social = { provider: string; subject: string; email: string | null; name: string };

const SEND_PATH = "/api/v1/auth/phone/send";
const VERIFY_PATH = "/api/v1/auth/phone/verify";
const PHONE_RE = /^\+[1-9]\d{7,14}$/;
const CODE_RE = /^\d{6}$/;
const DEFAULT_COOLDOWN = 168;
const DEFAULT_TTL = 180;
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_IP_DAILY = 20;
// One IPv4 address often fronts a whole Korean carrier NAT, so it gets a wider cap than an IPv6 /64.
const DEFAULT_IPV4_DAILY = 200;
const DEFAULT_GLOBAL_HOURLY = 500;
const DAY_MINUTES = 1440;
const HOUR_MINUTES = 60;

const LATEST_SENT = "SELECT sent_at FROM phone_codes WHERE phone = $1 ORDER BY sent_at DESC LIMIT 1";
const CONSUME_OPEN = "UPDATE phone_codes SET consumed_at = $2 WHERE phone = $1 AND consumed_at IS NULL";
const INSERT_CODE = "INSERT INTO phone_codes (id, phone, code_hash, expires_at, attempts, sent_at, consumed_at) VALUES ($1,$2,$3,$4,0,$5,NULL)";
const ACTIVE_CODE = "SELECT id, code_hash, expires_at, attempts FROM phone_codes WHERE phone = $1 AND consumed_at IS NULL ORDER BY sent_at DESC LIMIT 1";
// The attempt is taken before the code is compared, so concurrent guesses cannot all read the same count.
const TAKE_ATTEMPT = "UPDATE phone_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2 AND consumed_at IS NULL RETURNING attempts";
const DROP_CODE = "DELETE FROM phone_codes WHERE id = $1";
const CONSUME_ONE = "UPDATE phone_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL RETURNING id";
const BY_PHONE = "SELECT id FROM users WHERE phone = $1 AND is_employer = false";
const INSERT_USER = "INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash, phone) VALUES ($1,'phone',$2,'user','ko',$3,NULL,NULL,false,NULL,$2) ON CONFLICT DO NOTHING";
const INSERT_SOCIAL = "INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash, phone) VALUES ($1,$2,$3,$8,'ko',$4,$5,$6,false,NULL,$7)";
const ME = "SELECT id, provider, provider_subject, is_employer FROM users WHERE id = $1";
const LIST_PROVIDERS = "SELECT provider FROM user_identities WHERE user_id = $1";
const IDENTITY = "SELECT user_id FROM user_identities WHERE provider = $1 AND provider_subject = $2";
// ON CONFLICT instead of catching 23505: a caught violation aborts an enclosing transaction, so no query could follow it.
const INSERT_IDENTITY = "INSERT INTO user_identities (user_id, provider, provider_subject, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING user_id";

const envInt = (value: string | undefined, fallback: number, max: number): number => {
  if ((value === null || value === undefined) || value.trim() === "") {return fallback;}
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {return fallback;}
  return parsed;
};

export const phoneOf = (body: Body): string => {
  const phone = body.phone;
  if (typeof phone !== "string" || !PHONE_RE.test(phone)) {throw fieldError("phone", "must be E.164");}
  return phone;
};

export const codeOf = (body: Body): string => {
  const code = body.code;
  if (typeof code !== "string" || !CODE_RE.test(code)) {throw fieldError("code", "must be 6 digits");}
  return code;
};

const six = (): string => {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 1_000_000).padStart(6, "0");
};

const callerOf = async (ctx: Ctx): Promise<UserRow | null> => {
  const header = ctx.request.headers.get("authorization") || "";
  if (!header) {return null;}
  if (!header.startsWith("Bearer ")) {throw new HttpError(401, "UNAUTHENTICATED", "missing bearer token");}
  const user = await resolveUser(ctx, header.slice(7));
  if (user.accountType === "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "phone auth is for personal accounts");}
  return user;
};

// conflict names what is already linked elsewhere: the phone itself, or a social identity.
export const taken = (provider: string): HttpError =>
  new HttpError(409, "PHONE_TAKEN", "this login is already linked to another account", { conflict: provider === "phone" ? "PHONE" : "IDENTITY", provider });

export const bindIdentity = async (ctx: Ctx, userId: string, provider: string, subject: string): Promise<void> => {
  if (!provider || !subject) {return;}
  const existing = await one(ctx.deps.query, IDENTITY, [provider, subject]);
  if (existing) {
    if (String(existing.user_id) === userId) {return;}
    throw taken(provider);
  }
  if (await one(ctx.deps.query, INSERT_IDENTITY, [userId, provider, subject, ctx.now.toISOString()])) {return;}
  const again = await one(ctx.deps.query, IDENTITY, [provider, subject]);
  if (again && String(again.user_id) === userId) {return;}
  throw taken(provider);
};

const session = async (ctx: Ctx, userId: string, created: boolean): Promise<Response> => {
  await clearDeletion(ctx, userId);
  const body = await issue(ctx, userId);
  return data(200, { ...body, created, ...await signedInState(ctx, userId) }, ctx.rid);
};

/** True when the account can log in some way other than its phone. */
export const hasSocial = async (ctx: Ctx, userId: string): Promise<boolean> => {
  const me = await one(ctx.deps.query, ME, [userId]);
  const listed = await query(ctx.deps.query, LIST_PROVIDERS, [userId]);
  return [me?.provider, ...listed.rows.map((row) => row.provider)].some((provider) => provider && provider !== "phone");
};

/** IPv6 clients get a whole /64, so the per-IP cap keys on that prefix; IPv4 keys on the full address. */
const ipKey = (ip: string): string => {
  if (!ip.includes(":") || ip.includes(".")) {return ip;}
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...left, ...Array.from({ length: 8 - left.length - right.length }, () => "0"), ...right] : left;
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
};

// Seconds until the UTC-aligned window allow() counts in rolls over.
const windowLeft = (nowMs: number, minutes: number): number => minutes * 60 - (Math.floor(nowMs / 1000) % (minutes * 60));

let alarmedWindow = -1;

const capSends = async (ctx: Ctx): Promise<void> => {
  const nowMs = ctx.now.getTime();
  const key = ipKey(clientIp(ctx.request));
  const ipDaily = key.endsWith("::/64")
    ? envInt(ctx.env.PHONE_SEND_IP_DAILY, DEFAULT_IP_DAILY, 100_000)
    : envInt(ctx.env.PHONE_SEND_IPV4_DAILY, DEFAULT_IPV4_DAILY, 100_000);
  if (!(await allow(ctx.deps.query, "phone-send-ip", await ipLimitKey(ctx.env.AI_SHARED_SECRET, key), ipDaily, nowMs, 1, DAY_MINUTES))) {
    throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: windowLeft(nowMs, DAY_MINUTES) });
  }
  // A hard global deny would let one sender lock everyone out, so past the cap this only raises a cost alarm.
  const globalHourly = envInt(ctx.env.PHONE_SEND_GLOBAL_HOURLY, DEFAULT_GLOBAL_HOURLY, 1_000_000);
  const hour = Math.floor(nowMs / 3_600_000);
  if (!(await allow(ctx.deps.query, "phone-send-all", "all", globalHourly, nowMs, 1, HOUR_MINUTES)) && alarmedWindow !== hour) {
    // shortcut: once per isolate per hour, not once globally; move to a shared flag if the alarm gets noisy.
    alarmedWindow = hour;
    console.error(`phone-auth: SMS sends passed ${globalHourly} this hour`);
  }
};

/** Texts a new code and closes the older open one. 429 RATE_LIMITED inside the cooldown or past the per-IP daily cap, 503 NOT_CONFIGURED without SMS. */
export const sendPhoneCode = async (ctx: Ctx, phone: string, accountLocale: string | null = null) => {
  if (!phone.startsWith("+82")) {throw new HttpError(422, "PHONE_COUNTRY_UNSUPPORTED", "codes go to Korean numbers only");}
  const cooldown = envInt(ctx.env.PHONE_CODE_COOLDOWN_SEC, DEFAULT_COOLDOWN, 3600);
  const ttl = envInt(ctx.env.PHONE_CODE_TTL_SEC, DEFAULT_TTL, 3600);
  const latest = await one(ctx.deps.query, LATEST_SENT, [phone]);
  if ((latest?.sent_at !== null && latest?.sent_at !== undefined)) {
    const wait = Math.ceil((Date.parse(String(latest.sent_at)) + cooldown * 1000 - ctx.now.getTime()) / 1000);
    if (wait > 0) {throw new HttpError(429, "RATE_LIMITED", "resend cooldown", { retryAfterSec: wait });}
  }
  if (!ctx.deps.sms && !smsConfigured(ctx.env)) {
    throw new HttpError(503, "NOT_CONFIGURED", "sms provider is not configured");
  }
  await capSends(ctx);
  const id = crypto.randomUUID();
  const code = six();
  const now = ctx.now.toISOString();
  const expires = new Date(ctx.now.getTime() + ttl * 1000);
  await query(ctx.deps.query, CONSUME_OPEN, [phone, now]);
  await query(ctx.deps.query, INSERT_CODE, [id, phone, await sha256Hex(`${id}:${code}`), expires.toISOString(), now]);
  const sender = ctx.deps.sms ?? createSmsSender(ctx.env);
  const lang = langOf(ctx.request.headers.get("accept-language"), accountLocale);
  try {
    if (keepsTestMail(ctx.env) && isMadeUpPhone(phone)) {
      await keepTestMail(ctx.deps.query, { to: phone, subject: lang === "en" ? "[Push] Your code" : "[Push] 인증번호", text: smsText(code, lang) });
    } else {
      await sender.send(phone, code, id, lang);
    }
  } catch (error) {
    // A code nobody received must not hold the resend cooldown.
    await query(ctx.deps.query, DROP_CODE, [id]);
    if (error instanceof HttpError) {throw error;}
    throw new HttpError(503, "NOT_CONFIGURED", "sms provider is not configured");
  }
  return { cooldownSeconds: cooldown, expiresAt: ts(expires) };
};

// The review phone gets no SMS: its code is BOT_REVIEW_CODE.
const reviewSend = (ctx: Ctx) => ({
  cooldownSeconds: envInt(ctx.env.PHONE_CODE_COOLDOWN_SEC, DEFAULT_COOLDOWN, 3600),
  expiresAt: ts(new Date(ctx.now.getTime() + envInt(ctx.env.PHONE_CODE_TTL_SEC, DEFAULT_TTL, 3600) * 1000)),
});

const sendPhone = async (ctx: Ctx): Promise<Response> => {
  const phone = phoneOf(await readObject(ctx.request));
  const caller = await callerOf(ctx);
  if (isReviewPhone(ctx.env, phone)) {return data(202, reviewSend(ctx), ctx.rid);}
  return data(202, await sendPhoneCode(ctx, phone, caller?.locale ?? null), ctx.rid);
};

const insertSocial = async (ctx: Ctx, userId: string, social: Pick<Social, "provider" | "subject" | "name">, phone: string | null, email: string | null, profilePublic?: boolean): Promise<void> => {
  const now = ctx.now.toISOString();
  const params: Array<unknown> = [userId, social.provider, social.subject, now, email, email ? now : null, phone, accountName(social.name)];
  if (profilePublic === undefined) {
    await query(ctx.deps.query, INSERT_SOCIAL, params);
    return;
  }
  await query(ctx.deps.query, withProfileChoice(INSERT_SOCIAL, params.length + 1), [...params, profilePublic]);
};

/** Checks the newest open code for this phone and takes one attempt. Returns the code row id, still unconsumed. */
export const checkPhoneCode = async (ctx: Ctx, phone: string, code: string): Promise<string> => {
  const max = envInt(ctx.env.PHONE_CODE_MAX_ATTEMPTS, DEFAULT_ATTEMPTS, 20);
  const row = await one(ctx.deps.query, ACTIVE_CODE, [phone]);
  if (!row) {throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid");}
  if (Date.parse(String(row.expires_at)) <= ctx.now.getTime()) {
    await query(ctx.deps.query, CONSUME_ONE, [String(row.id), ctx.now.toISOString()]);
    throw new HttpError(400, "PHONE_CODE_EXPIRED", "code is expired");
  }
  const taken = Number(row.attempts) < max ? await one(ctx.deps.query, TAKE_ATTEMPT, [String(row.id), max]) : null;
  if (!taken) {
    // A newer code replaced this one while it was checked: no try was taken from either.
    if (await one(ctx.deps.query, "SELECT 1 AS gone FROM phone_codes WHERE id = $1 AND consumed_at IS NOT NULL", [String(row.id)])) {
      throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid");
    }
    throw new HttpError(429, "RATE_LIMITED", "too many attempts", { reason: "TOO_MANY_ATTEMPTS", maxAttempts: max });
  }
  if (await sha256Hex(`${String(row.id)}:${code}`) !== String(row.code_hash)) {
    throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid", { attemptsLeft: Math.max(0, max - Number(taken.attempts)) });
  }
  return String(row.id);
};

export const consumePhoneCode = async (ctx: Ctx, id: string): Promise<void> => {
  if (!(await one(ctx.deps.query, CONSUME_ONE, [id, ctx.now.toISOString()]))) {
    throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid");
  }
};

// The review phone has no phone_codes row to count attempts on, so its tries are counted per phone per hour, right ones included.
const checkReviewCode = async (ctx: Ctx, phone: string, code: string): Promise<void> => {
  const max = envInt(ctx.env.PHONE_CODE_MAX_ATTEMPTS, DEFAULT_ATTEMPTS, 20);
  if (!(await allow(ctx.deps.query, "phone-review", phone, max, ctx.now.getTime(), 1, HOUR_MINUTES))) {
    throw rateLimited(ctx.now.getTime(), "too many attempts", { reason: "TOO_MANY_ATTEMPTS", maxAttempts: max }, HOUR_MINUTES);
  }
  if (!(await isReviewLogin(ctx.env, phone, code))) {throw new HttpError(400, "PHONE_CODE_INVALID", "code is invalid");}
};

const SAME_LOGIN = `SELECT u.id FROM users u WHERE NOT u.is_employer AND ((u.provider = $1 AND u.provider_subject = $2)
  OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id AND i.provider = $1 AND i.provider_subject = $2)) LIMIT 1`;

// The account of this login, which another request made a moment ago.
const madeMeanwhile = async (ctx: Ctx, social: Social): Promise<Response | null> => {
  const found = await one(ctx.deps.query, SAME_LOGIN, [social.provider, social.subject]);
  return found ? session(ctx, String(found.id), false) : null;
};

/** A new personal social login gets its account at once; the phone is asked for later, when the user applies. */
export const createSocialAccount = async (ctx: Ctx, social: Social, profilePublic?: boolean): Promise<Response> => {
  const userId = crypto.randomUUID();
  try {
    await insertSocial(ctx, userId, social, null, social.email, profilePublic);
    await noteSignup(ctx, userId, social.email);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    const same = await madeMeanwhile(ctx, social);
    if (same) {return same;}
    if (!social.email) {throw error;}
    // The email already belongs to another account: keep the login, drop the email.
    try {
      await insertSocial(ctx, userId, social, null, null, profilePublic);
      await noteSignup(ctx, userId, null);
    } catch (error_) {
      if (!isUnique(error_)) {throw error_;}
      const again = await madeMeanwhile(ctx, social);
      if (again) {return again;}
      throw taken(social.provider);
    }
  }
  await bindIdentity(ctx, userId, social.provider, social.subject);
  return session(ctx, userId, true);
};

// The personal account of a verified phone, made when there is none. ON CONFLICT: a caught violation would abort the
// transaction this may run in.
const accountOf = async (ctx: Ctx, phone: string, profilePublic?: boolean): Promise<{ userId: string; created: boolean }> => {
  const owner = await one(ctx.deps.query, BY_PHONE, [phone]);
  if (owner) {return { userId: String(owner.id), created: false };}
  const userId = crypto.randomUUID();
  const params: Array<unknown> = [userId, phone, ctx.now.toISOString()];
  const [sql, values] = profilePublic === undefined ? [INSERT_USER, params] : [withProfileChoice(INSERT_USER, 4), [...params, profilePublic]];
  const made = await query(ctx.deps.query, sql, values)
    .then((result) => result.rowCount !== 0)
    .catch((error: unknown) => {
      if (!isUnique(error)) {throw error;}
      return false;
    });
  if (made) {return { userId, created: true };}
  const raced = await one(ctx.deps.query, BY_PHONE, [phone]);
  // No personal account holds the phone, so the clash is a leftover ('phone', number) login on another account.
  if (!raced) {throw taken("phone");}
  return { userId: String(raced.id), created: false };
};

const verifyPhone = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const phone = phoneOf(body);
  const code = codeOf(body);
  const profilePublic = profilePublicOf(body);
  let codeId: string | null = null;
  if (isReviewPhone(ctx.env, phone)) {
    await checkReviewCode(ctx, phone, code);
  } else {
    codeId = await checkPhoneCode(ctx, phone, code);
  }
  const { userId, created } = await finishSignInStep(ctx, async (inner) => {
    if (codeId) {await consumePhoneCode(inner, codeId);}
    const account = await accountOf(inner, phone, profilePublic);
    await bindIdentity(inner, account.userId, "phone", phone);
    await clearDeletion(inner, account.userId);
    return account;
  });
  // Best effort and outside the transaction: it must not undo the account.
  if (created) {await noteSignup(ctx, userId, null);}
  const tokens = await issue(ctx, userId);
  return data(200, { ...tokens, created, ...await signedInState(ctx, userId) }, ctx.rid);
};

export const dispatchPhoneAuth = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === SEND_PATH) {return sendPhone(ctx);}
  if (path === VERIFY_PATH) {return verifyPhone(ctx);}
  return null;
};
