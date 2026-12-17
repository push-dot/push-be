import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { imageObjectKey, objectKeyOf, readFile } from "../files.ts";
import type { FilesBucket } from "../files.ts";
import { HttpError, data, fieldError } from "../http.ts";
import type { Ctx } from "../types.ts";
import { tooLarge } from "../upload-body.ts";
import { IMAGE_MAX_BYTES, assertStorageRoom, declaredTooLarge, sniffImage, storageUsage } from "../upload-rules.ts";

const EXT = new Map([["image/jpeg", ".jpg"], ["image/png", ".png"], ["image/webp", ".webp"], ["image/heic", ".heic"]]);
const KEY = /^[0-9a-f]{32}\.(jpg|png|webp|heic)$/;

const mediaType = (key: string): string => {
  if (key.endsWith(".png")) {return "image/png";}
  if (key.endsWith(".webp")) {return "image/webp";}
  if (key.endsWith(".heic")) {return "image/heic";}
  return "image/jpeg";
};

const base64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x80_00) {bin += String.fromCharCode(...bytes.subarray(i, i + 0x80_00));}
  return btoa(bin);
};

const INSERT_IMAGE = "INSERT INTO upload_images (key, user_id, mime_type, content, created_at, object_key, size) VALUES ($1, $2, $3, decode($4, 'base64'), $5, $6, $7)";

// With the IMAGES bucket bound the bytes go to R2 and the row keeps only the key and size.
const insertImage = async (q: Query, bucket: FilesBucket | undefined, userId: string, mime: string, bytes: Uint8Array, at: string): Promise<string> => {
  const key = crypto.randomUUID().replaceAll("-", "") + EXT.get(mime);
  const objectKey = bucket ? imageObjectKey(key) : null;
  if (bucket && objectKey) {await bucket.put(objectKey, bytes, { httpMetadata: { contentType: mime } });}
  try {
    await query(q, INSERT_IMAGE, [key, userId, mime, objectKey ? null : base64(bytes), at, objectKey, bytes.length]);
  } catch (error) {
    if (bucket && objectKey) {await bucket.delete(objectKey).catch(() => undefined);}
    throw error;
  }
  return key;
};

/** An image fetched for the user (an OAuth profile photo). Null when it is not an image, too large, or over the user's storage quota. */
export const storeImage = async (q: Query, bucket: FilesBucket | undefined, userId: string, bytes: Uint8Array, at: string): Promise<string | null> => {
  const mime = sniffImage(bytes);
  if (mime === null || bytes.length > IMAGE_MAX_BYTES) {return null;}
  const usage = await storageUsage(q, userId);
  if (usage.usedBytes + bytes.length > usage.limitBytes) {return null;}
  return insertImage(q, bucket, userId, mime, bytes, at);
};

export const uploadImage = async (ctx: Ctx): Promise<Response> => {
  if (declaredTooLarge(ctx.request, IMAGE_MAX_BYTES)) {throw tooLarge();}
  const form = await ctx.request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required");}
  if (file.size > IMAGE_MAX_BYTES) {throw tooLarge();}
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > IMAGE_MAX_BYTES) {throw tooLarge();}
  const mime = sniffImage(bytes);
  if (mime === null) {throw fieldError("file", "unsupported image type");}
  await assertStorageRoom(ctx.deps.query, ctx.user.id, bytes.length);
  const key = await insertImage(ctx.deps.query, ctx.env.IMAGES, ctx.user.id, mime, bytes, ctx.now.toISOString());
  return data(201, { key, url: "/api/v1/uploads/images/" + key }, ctx.rid);
};

export const getImage = async (ctx: Ctx, key: string): Promise<Response> => {
  if (!KEY.test(key)) {throw fieldError("key", "invalid image key");}
  const row = await one(ctx.deps.query, "SELECT object_key, encode(content, 'base64') AS content FROM upload_images WHERE key = $1", [key]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const objectKey = objectKeyOf(row.object_key);
  const body = objectKey
    ? await readFile(ctx.env.IMAGES, objectKey)
    : Uint8Array.from(atob(String(row.content ?? "").replaceAll(/\s+/g, "")), (ch) => ch.charCodeAt(0));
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
