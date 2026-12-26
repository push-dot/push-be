import { isUnique, one } from "../db.ts";
import { clientIp, data, sha256Hex } from "../http.ts";
import { hashPassword } from "../mail/password.ts";
import { ipLimitKey } from "../ratelimit.ts";
import { finishSignInStep } from "../sign-in-repeat.ts";
import type { Ctx } from "../types.ts";
import { issue } from "./auth-session.ts";
import { notFound } from "./company-shared.ts";
import { limitEmail, refuseEmailAsPassword, requireAgreedTerms, requireDisplayName, requirePassword, requireString } from "./email-auth.ts";
import { readObject } from "./recruiting-shared.ts";
import { emailTaken } from "./social-sign-in.ts";

const SIGNUP_IP_PER_MINUTE = 10;

const LIVE_INVITE = "SELECT i.email FROM company_invites i JOIN companies c ON c.id = i.company_id WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > $2 AND c.deletion_requested_at IS NULL";
const USER_BY_EMAIL = "SELECT id, is_employer FROM users WHERE lower(email) = lower($1)";

// One statement: the invitation is claimed only if the account, its membership and its terms record are written too.
// The claim repeats every condition of LIVE_INVITE, so a take-back, a newer mail or a second request in between wins nothing.
const JOIN_BY_INVITE = `WITH claimed AS (
    UPDATE company_invites i SET accepted_at = $2 FROM companies c
    WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > $2 AND c.id = i.company_id AND c.deletion_requested_at IS NULL
    RETURNING i.company_id, lower(i.email) AS email
  ), u AS (
    INSERT INTO users (id, provider, provider_subject, display_name, locale, created_at, email, email_verified_at, is_employer, password_hash)
    SELECT $3::uuid, 'email', email, $4, 'ko', $2, email, $2, true, $5 FROM claimed RETURNING id
  ), m AS (
    INSERT INTO company_members (company_id, user_id, role, created_at) SELECT claimed.company_id, u.id, 'MEMBER', $2 FROM claimed, u RETURNING user_id
  )
  INSERT INTO user_consents (user_id, reference_data, updated_at, terms_version, age14_at, service_terms_at, privacy_at)
  SELECT m.user_id, false, $2, $6, $2, $2, $2 FROM m RETURNING user_id`;

/** An invited person without an account: the address, the company and the role come from the invitation only. */
export const signupByInvite = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const token = requireString(body, "token");
  // The fields are checked before the token is read, so their errors say nothing about it.
  const displayName = requireDisplayName(body.displayName);
  const password = requirePassword(body.password);
  const termsVersion = requireAgreedTerms(ctx, body);
  await limitEmail(ctx, "signup-invite-ip", await ipLimitKey(ctx.env.AI_SHARED_SECRET, clientIp(ctx.request)), SIGNUP_IP_PER_MINUTE);
  const tokenHash = await sha256Hex(token);
  const now = ctx.now.toISOString();
  const invite = await one(ctx.deps.query, LIVE_INVITE, [tokenHash, now]);
  if (!invite) {throw notFound();}
  const email = String(invite.email).toLowerCase();
  // Only the holder of the link sees this, and the invitation stays open: they sign in and accept it.
  const existing = await one(ctx.deps.query, USER_BY_EMAIL, [email]);
  if (existing) {throw emailTaken(existing);}
  refuseEmailAsPassword(password, email);
  const passwordHash = await hashPassword(password);
  const { userId } = await finishSignInStep(ctx, async (inner) => {
    let joined;
    try {
      joined = await one(inner.deps.query, JOIN_BY_INVITE, [tokenHash, now, crypto.randomUUID(), displayName, passwordHash, termsVersion]);
    } catch (error) {
      if (!isUnique(error)) {throw error;}
      // Read outside: a failed insert ends the transaction.
      const taken = await one(ctx.deps.query, USER_BY_EMAIL, [email]);
      if (taken) {throw emailTaken(taken);}
      throw error;
    }
    if (!joined) {throw notFound();}
    return { userId: String(joined.user_id) };
  });
  return data(200, await issue(ctx, userId), ctx.rid);
};
