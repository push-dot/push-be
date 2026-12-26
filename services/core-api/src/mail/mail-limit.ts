import { boundTransaction } from "../billing/credits.ts";
import { isLockTimeout, one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError } from "../http.ts";
import { ipLimitKey } from "../ratelimit.ts";
import type { Ctx } from "../types.ts";

export type MailKind = "INVITE" | "CONTACT" | "COMPANY" | "SIGNUP" | "RESET";
export type MailReason = "INVITE_COMPANY" | "MAIL_ADDRESS" | "MAIL_ACCOUNT";

/** At most `max` mails of these kinds, by the asker or by the address, in any window of `hours`. */
export type MailLimit = {
  by: "owner" | "address";
  kinds: ReadonlyArray<MailKind>;
  max: number;
  hours: number;
  reason: MailReason;
};

const HOUR_MS = 60 * 60 * 1000;
const KEPT_MS = 48 * HOUR_MS;

// The newest row that fills the limit: the limit opens when it leaves the window.
const FILLED_BY_OWNER = "SELECT sent_at FROM mail_sends WHERE owner = $1 AND kind = ANY($2::text[]) AND sent_at > $3 ORDER BY sent_at DESC OFFSET $4 LIMIT 1";
const FILLED_BY_ADDRESS = "SELECT sent_at FROM mail_sends WHERE address_hash = $1 AND kind = ANY($2::text[]) AND sent_at > $3 ORDER BY sent_at DESC OFFSET $4 LIMIT 1";

/** Holds `name` until the transaction of `q` ends. A lock held past 3 s is 429 with retryAfterSec 1. */
export const lockMail = async (q: Query, name: string): Promise<void> => {
  await boundTransaction(q, "3s");
  try {
    await query(q, "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [name]);
  } catch (error) {
    if (isLockTimeout(error)) {throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: 1 });}
    throw error;
  }
};

/**
 * Counts one mail inside the caller's transaction and returns the id of its row. At a limit: 429 RATE_LIMITED with
 * retryAfterSec, retryAt and reason, and nothing is written. The owner is locked before the address, always.
 */
export const claimMail = async (ctx: Ctx, q: Query, mail: {
  kind: MailKind;
  owner: string | null;
  address: string;
  limits: ReadonlyArray<MailLimit>;
}): Promise<string> => {
  const hash = await ipLimitKey(ctx.env.AI_SHARED_SECRET, mail.address.toLowerCase());
  if (mail.owner !== null) {await lockMail(q, `mail-owner:${mail.owner}`);}
  await lockMail(q, `mail-address:${hash}`);
  const now = ctx.now.getTime();
  let refused: { opens: number; reason: MailReason } | null = null;
  for (const limit of mail.limits) {
    const span = limit.hours * HOUR_MS;
    const filled = await one(q, limit.by === "owner" ? FILLED_BY_OWNER : FILLED_BY_ADDRESS,
      [limit.by === "owner" ? mail.owner : hash, limit.kinds, new Date(now - span).toISOString(), limit.max - 1]);
    if (!filled) {continue;}
    const sent = filled.sent_at instanceof Date ? filled.sent_at.getTime() : Date.parse(String(filled.sent_at));
    if (!refused || sent + span > refused.opens) {refused = { opens: sent + span, reason: limit.reason };}
  }
  if (refused) {
    throw new HttpError(429, "RATE_LIMITED", "mail limit reached", {
      retryAfterSec: Math.max(1, Math.ceil((refused.opens - now) / 1000)),
      retryAt: new Date(refused.opens).toISOString(),
      reason: refused.reason,
    });
  }
  const id = crypto.randomUUID();
  await query(q, "INSERT INTO mail_sends (id, kind, owner, address_hash, sent_at) VALUES ($1, $2, $3, $4, $5)",
    [id, mail.kind, mail.owner, hash, ctx.now.toISOString()]);
  return id;
};

/** A mail that could not be sent is not counted. */
export const releaseMail = async (q: Query, id: string): Promise<void> => {
  await query(q, "DELETE FROM mail_sends WHERE id = $1", [id]);
};

export const purgeMailSends = async (q: Query, now: Date): Promise<void> => {
  await query(q, "DELETE FROM mail_sends WHERE sent_at < $1", [new Date(now.getTime() - KEPT_MS).toISOString()]);
};
