import { recordAuditEvent } from "./audit.ts";
import { query } from "./db.ts";
import { clientIp, sha256Hex } from "./http.ts";
import { errorForLog } from "./observability.ts";
import { allow, ipLimitKey } from "./ratelimit.ts";
import type { Ctx } from "./types.ts";

export const RISK_WINDOW_MINUTES = 10;
export const RISK_BURST = 5;

// shortcut: small suffix list, not the full PSL; extend when a new country matters.
const MULTI_LABEL_SUFFIXES = new Set([
  "co.kr", "ac.kr", "go.kr", "or.kr", "ne.kr", "re.kr", "co.jp", "co.uk", "com.au",
]);

const ipv6Hextets = (value: string): Array<string> | null => {
  if (value.includes("%")) {return null;}
  const halves = value.split("::");
  if (halves.length > 2) {return null;}
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) {return null;}
  if (halves.length === 2 && left.length + right.length > 7) {return null;}
  const hextets = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (!hextets.every((hextet) => /^[0-9a-fA-F]{1,4}$/.test(hextet))) {return null;}
  return hextets.map((hextet) => Number.parseInt(hextet, 16).toString(16));
};

/** IPv4 /24 (first three octets) or IPv6 /64 (first four hextets); anything else is `unknown`. */
export const ipBucket = (ip: string): string => {
  const value = ip.trim();
  if (!value) {return "unknown";}
  if (value.includes(":")) {
    const hextets = ipv6Hextets(value);
    return hextets ? hextets.slice(0, 4).join(":") : "unknown";
  }
  const parts = value.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return "unknown";
  }
  return parts.map(Number).slice(0, 3).join(".");
};

/** Lowercased registrable domain for the reviewer; it never contributes to the risk decision. */
export const emailDomain = (email: string | null): string | null => {
  if (!email) {return null;}
  const at = email.lastIndexOf("@");
  const labels = (at < 0 ? email : email.slice(at + 1)).trim().toLowerCase().split(".").filter(Boolean);
  if (labels.length === 0) {return null;}
  if (labels.length > 2 && MULTI_LABEL_SUFFIXES.has(labels.slice(-2).join("."))) {
    return labels.slice(-3).join(".");
  }
  return labels.slice(-2).join(".");
};

/**
 * Flags the 5th and later account created from one IP bucket in RISK_WINDOW_MINUTES for human review.
 * Never blocks, disables, or throws: a failure here must not fail the signup.
 */
export const noteSignup = async (ctx: Ctx, userId: string, email: string | null): Promise<void> => {
  try {
    const bucket = ipBucket(clientIp(ctx.request));
    if (bucket === "unknown") {return;}
    const within = await allow(
      ctx.deps.query, "signup-risk", await ipLimitKey(ctx.env.AI_SHARED_SECRET, bucket), RISK_BURST - 1, ctx.now.getTime(), 1, RISK_WINDOW_MINUTES,
    );
    if (within) {return;}
    await query(ctx.deps.query,
      "INSERT INTO signup_reviews (user_id, reason, ip_bucket_hash, email_domain, created_at) VALUES ($1, 'IP_BURST', $2, $3, $4)",
      [userId, await sha256Hex(bucket), emailDomain(email), ctx.now.toISOString()]);
    await recordAuditEvent(ctx.deps.query, {
      eventCode: "signup.review_flagged",
      trigger: "check",
      step: "note_signup",
      actor: { kind: "user", userId },
      targetId: userId,
      args: { reason: "IP_BURST" },
    });
  } catch (error) {
    console.warn(`signup-risk: could not flag signup review: ${errorForLog(error)}`);
  }
};