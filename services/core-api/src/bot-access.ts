import type { CoreEnv } from "./types.ts";

export const OPEN_SEATS = 200;
export const INVITE_USES = 2;

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

const listOf = (value: string | undefined): Array<string> =>
  (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);

/** The App Review login: one phone with a fixed code. Only APP_ENV=production honors it. */
const reviewLogin = (env: CoreEnv): { phone: string; code: string } | null => {
  const phone = env.BOT_REVIEW_PHONE?.trim() ?? "";
  const code = env.BOT_REVIEW_CODE?.trim() ?? "";
  if (env.APP_ENV !== "production" || !phone || !code) {return null;}
  return { phone, code };
};

export const isReviewPhone = (env: CoreEnv, phone: string): boolean => reviewLogin(env)?.phone === phone;

/** A phone whose App Store Sandbox and Google test purchases count in production. */
export const isSandboxPhone = (env: CoreEnv, phone: string): boolean => isReviewPhone(env, phone) || listOf(env.STORE_SANDBOX_PHONES).includes(phone);

const digest = async (text: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Compares digests, not the codes, so the time taken does not track how much of the code matched. */
export const isReviewLogin = async (env: CoreEnv, phone: string, code: string): Promise<boolean> => {
  const review = reviewLogin(env);
  if (review === null || review.phone !== phone) {return false;}
  return (await digest(code)) === (await digest(review.code));
};

/** Team and review accounts enter without an open seat or an invite. */
export const isStaffPhone = (env: CoreEnv, phone: string | null): boolean =>
  phone !== null && (listOf(env.BOT_STAFF_PHONES).includes(phone) || isReviewPhone(env, phone));

/** Plans that bill the user: the same tiers the bot limits table names, read from users.plan (expiry resets it to FREE). */
export const isPaidPlan = (plan: unknown): boolean => ["PRO", "ULTRA"].includes(String(plan ?? "").trim().toUpperCase());

/** BOT_ACCESS_OPEN=true lets every verified personal account in. Off unless set. */
const isAccessOpen = (env: CoreEnv): boolean => env.BOT_ACCESS_OPEN?.trim().toLowerCase() === "true";

export type DirectSource = "STAFF" | "PAID" | "PUBLIC";

/** How an account enters with no open seat and no invite, or null when it has to take a seat or wait. Staff first, then paid, then the open switch. */
export const directSource = (env: CoreEnv, phone: string | null, plan: unknown): DirectSource | null => {
  if (isStaffPhone(env, phone)) {return "STAFF";}
  if (isPaidPlan(plan)) {return "PAID";}
  return isAccessOpen(env) ? "PUBLIC" : null;
};

/** The web page of an invite (it opens the app or the App Store). Without the setting, the app's own link. */
export const inviteUrl = (env: CoreEnv, code: string): string => {
  const origin = (env.BOT_INVITE_WEB_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return origin ? `${origin}/invite/${code}` : `pushbot://invite/${code}`;
};

export const newInviteCode = (): string => {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
};

export const parseInviteCode = (value: unknown): string | null => {
  if (typeof value !== "string") {return null;}
  const code = value.trim().toUpperCase();
  return CODE_RE.test(code) ? code : null;
};
