import type { CoreEnv } from "./types.ts";

export const OPEN_SEATS = 200;
export const INVITES_PER_MEMBER = 2;

const CLIENT_HEADER = "x-client-app";
const BOT_CLIENT = "push-bot";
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

export const isReviewLogin = (env: CoreEnv, phone: string, code: string): boolean => {
  const review = reviewLogin(env);
  return review !== null && review.phone === phone && review.code === code;
};

/** Team and review accounts enter without an open seat or an invite. */
export const isStaffPhone = (env: CoreEnv, phone: string): boolean =>
  listOf(env.BOT_STAFF_PHONES).includes(phone) || isReviewPhone(env, phone);

export const isBotClient = (request: Request): boolean =>
  request.headers.get(CLIENT_HEADER)?.trim().toLowerCase() === BOT_CLIENT;

export const isBotApi = (path: string): boolean => path === "/api/v1/bots" || path.startsWith("/api/v1/bots/");

export const inviteUrl = (code: string): string => `pushbot://invite/${code}`;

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
