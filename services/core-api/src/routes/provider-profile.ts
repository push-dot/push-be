import { one, query } from "../db.ts";
import type { Ctx } from "../types.ts";
import { storeImage, takesPictures } from "./images.ts";
import { assertCleanPicture, readsPictures } from "../picture-check.ts";
import { errorForLog } from "../error-log.ts";

export const PLACEHOLDER_NAME = "user";
const MAX_NAME = 20;
const MAX_PHOTO_BYTES = 2 << 20;
const PHOTO_TIMEOUT_MS = 4000;
const PHOTO_HOSTS = [".googleusercontent.com", ".githubusercontent.com"];
const GOOGLE_SIZE = /=s\d+(-c)?$/;

export type ProviderProfile = { name: string; picture: string | null };

const HANGUL = /[ㄱ-ㆎ가-힣]/;

export const personName = (given: unknown, family: unknown): string => {
  const first = typeof given === "string" ? given.trim() : "";
  const last = typeof family === "string" ? family.trim() : "";
  if (HANGUL.test(first + last)) {return last + first;}
  return [first, last].filter(Boolean).join(" ");
};

export const photoUrlOf = (raw: string | null): URL | null => {
  if (!raw) {return null;}
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !PHOTO_HOSTS.some((host) => url.hostname.endsWith(host))) {return null;}
  if (url.hostname.endsWith(".googleusercontent.com") && GOOGLE_SIZE.test(url.pathname)) {
    url.pathname = url.pathname.replace(GOOGLE_SIZE, "=s400-c");
  }
  return url;
};

const fetchPhoto = async (ctx: Ctx, url: URL): Promise<Uint8Array | null> => {
  const res = await (ctx.deps.fetch ?? fetch)(url, { signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) });
  if (!res.ok) {return null;}
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > 0 && bytes.length <= MAX_PHOTO_BYTES ? bytes : null;
};

/** The name an account is given: what the provider sent, trimmed and cut, or the stand-in. */
export const accountName = (raw: string): string => raw.trim().slice(0, MAX_NAME) || PLACEHOLDER_NAME;

const fillName = async (ctx: Ctx, userId: string, raw: string): Promise<void> => {
  const name = accountName(raw);
  if (name === PLACEHOLDER_NAME) {return;}
  await query(ctx.deps.query, "UPDATE users SET display_name = $2 WHERE id = $1 AND display_name = $3", [userId, name, PLACEHOLDER_NAME]);
};

const fillPhoto = async (ctx: Ctx, userId: string, raw: string | null): Promise<void> => {
  const url = photoUrlOf(raw);
  if (!url) {return;}
  const at = ctx.now.toISOString();
  await query(ctx.deps.query, "INSERT INTO profiles (user_id, created_at, updated_at) VALUES ($1,$2,$2) ON CONFLICT (user_id) DO NOTHING", [userId, at]);
  const row = await one(ctx.deps.query, "SELECT avatar_key FROM profiles WHERE user_id = $1", [userId]);
  if (row?.avatar_key || !takesPictures(ctx.env, ctx.now)) {return;}
  const bytes = await fetchPhoto(ctx, url);
  if (!bytes) {return;}
  // A refused or unchecked photo is thrown and not kept; fillProviderProfile logs it and the sign-in goes on.
  const check = readsPictures(ctx.env, ctx.now) ? (mime: string, clean: Uint8Array) => assertCleanPicture(ctx, mime, clean) : undefined;
  const key = await storeImage(ctx.deps.query, ctx.env.IMAGES, userId, bytes, at, check);
  if (!key) {return;}
  await query(ctx.deps.query, "UPDATE profiles SET avatar_key = $2, updated_at = $3 WHERE user_id = $1 AND avatar_key IS NULL", [userId, key, at]);
};

export const fillProviderProfile = async (ctx: Ctx, userId: string, profile: ProviderProfile): Promise<void> => {
  await fillName(ctx, userId, profile.name).catch((error: unknown) => { console.error(`sign-in name not kept: ${errorForLog(error)}`); });
  await fillPhoto(ctx, userId, profile.picture).catch((error: unknown) => { console.error(`sign-in photo not kept: ${errorForLog(error)}`); });
};
