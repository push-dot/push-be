import { pictureReaderOn } from "../../../code-api/src/picture-from.ts";
import { isUnique, one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { imageObjectKey, objectKeyOf, readFile, requireFilesBucket } from "../files.ts";
import type { FilesBucket } from "../files.ts";
import { HttpError, data, fieldError } from "../http.ts";
import { stripImageMetadata } from "../image-metadata.ts";
import type { CoreEnv, Ctx } from "../types.ts";
import { assertCleanPicture, readsPictures } from "../picture-check.ts";
import { langOf } from "../reply-lang.ts";
import { readForm } from "./recruiting-shared.ts";
import { tooLarge } from "../upload-body.ts";
import { IMAGE_MAX_BYTES, assertStorageRoom, declaredTooLarge, sniffImage, storageUsage } from "../upload-rules.ts";
import { ignored } from "../ignored.ts";

const EXT = new Map([["image/jpeg", ".jpg"], ["image/png", ".png"], ["image/webp", ".webp"], ["image/heic", ".heic"]]);
const KEY = /^[0-9a-f]{32}\.(jpg|png|webp|heic)$/;

const mediaType = (key: string): string => {
  if (key.endsWith(".png")) {return "image/png";}
  if (key.endsWith(".webp")) {return "image/webp";}
  if (key.endsWith(".heic")) {return "image/heic";}
  return "image/jpeg";
};

const INSERT_IMAGE = "INSERT INTO upload_images (key, user_id, mime_type, created_at, object_key, size) VALUES ($1, $2, $3, $4, $5, $6)";

// The bytes go to R2; the row keeps only the key and size.
const insertImage = async (q: Query, bucket: FilesBucket, userId: string, mime: string, bytes: Uint8Array, at: string, rowId: string = crypto.randomUUID()): Promise<string> => {
  const key = rowId.replaceAll("-", "") + EXT.get(mime);
  const objectKey = imageObjectKey(key);
  await bucket.put(objectKey, bytes, { httpMetadata: { contentType: mime } });
  try {
    await query(q, INSERT_IMAGE, [key, userId, mime, at, objectKey, bytes.length]);
  } catch (error) {
    // A key that ran again has the first run's object key.
    if (!isUnique(error)) {await bucket.delete(objectKey).catch(() => ignored("the storage sweep removes an object without a row"));}
    throw error;
  }
  return key;
};

/**
 * An image fetched for the user (an OAuth profile photo). Null when it is not an image, too large, over the user's storage quota,
 * or no IMAGES bucket is bound. `check` throws for a picture that must not be kept.
 */
export const storeImage = async (
  q: Query, bucket: FilesBucket | undefined, userId: string, bytes: Uint8Array, at: string, check?: (mime: string, clean: Uint8Array) => Promise<void>,
): Promise<string | null> => {
  const mime = sniffImage(bytes);
  if (!bucket || mime === null || bytes.length > IMAGE_MAX_BYTES) {return null;}
  const clean = stripImageMetadata(bytes, mime);
  const usage = await storageUsage(q, userId);
  if (usage.usedBytes + clean.length > usage.limitBytes) {return null;}
  await check?.(mime, clean);
  return insertImage(q, bucket, userId, mime, clean, at);
};

/** Pictures are taken when PICTURE_UPLOADS is "on", or from 00:00 KST of PICTURE_READER_FROM. */
export const takesPictures = (env: CoreEnv, now: Date = new Date()): boolean =>
  env.PICTURE_UPLOADS === "on" || pictureReaderOn(env.PICTURE_READER_FROM, now);

const picturesOff = (ctx: Ctx): HttpError => new HttpError(422, "PICTURE_UPLOADS_OFF",
  langOf(ctx.request.headers.get("accept-language"), ctx.user.locale) === "en"
    ? "Photo uploads are off for now. We'll open them again soon." : "지금은 사진을 올릴 수 없어요. 곧 다시 열게요.",
  { field: "file" });

const uploadImage = async (ctx: Ctx): Promise<Response> => {
  if (!takesPictures(ctx.env, ctx.now)) {throw picturesOff(ctx);}
  if (declaredTooLarge(ctx.request, IMAGE_MAX_BYTES)) {throw tooLarge();}
  const form = await readForm(ctx.request);
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required");}
  if (file.size > IMAGE_MAX_BYTES) {throw tooLarge();}
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > IMAGE_MAX_BYTES) {throw tooLarge();}
  const mime = sniffImage(bytes);
  if (mime === null) {throw fieldError("file", "unsupported image type");}
  const clean = stripImageMetadata(bytes, mime);
  await assertStorageRoom(ctx.deps.query, ctx.user.id, clean.length);
  if (readsPictures(ctx.env, ctx.now)) {await assertCleanPicture(ctx, mime, clean);}
  const key = await insertImage(ctx.deps.query, requireFilesBucket(ctx.env.IMAGES), ctx.user.id, mime, clean, ctx.now.toISOString(), ctx.rowId);
  return data(201, { key, url: "/api/v1/uploads/images/" + key }, ctx.rid);
};

const getImage = async (ctx: Ctx, key: string): Promise<Response> => {
  if (!KEY.test(key)) {throw fieldError("key", "invalid image key");}
  // A picture only a report or a hidden post still holds is kept, not served. One that nothing names yet was just uploaded.
  const row = await one(ctx.deps.query,
    "SELECT object_key FROM upload_images WHERE key = $1 AND (image_shown($1) OR NOT image_in_use($1))", [key]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const objectKey = objectKeyOf(row.object_key);
  const body = objectKey ? await readFile(ctx.env.IMAGES, objectKey) : null;
  if (!body) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return new Response(body, { status: 200, headers: { "content-type": mediaType(key), "x-request-id": ctx.rid } });
};

export const isImageRead = (method: string, path: string): boolean =>
  method === "GET" && path.startsWith("/api/v1/uploads/images/") && !path.includes("..");

export const dispatchImages = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/uploads/images") {return ctx.request.method === "POST" ? uploadImage(ctx) : null;}
  if (isImageRead(ctx.request.method, path)) {return getImage(ctx, path.slice("/api/v1/uploads/images/".length));}
  return null;
};
