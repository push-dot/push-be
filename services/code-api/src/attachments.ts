/**
 * Files and images a user attaches to a Code message. POST /api/v1/code/attachments stores one upload
 * and returns its id; a message (or session create) names up to ten ids in `attachments`. The runner
 * copies them into the session workspace and tells the model where they are; images reach the model
 * as images through OpenCode's read tool.
 */

import { HttpError, fieldError, parseUuid } from "./http.ts";
import type { AttachmentMeta, SessionStore } from "./types.ts";

export const ATTACHMENT_MAX_BYTES = 10 << 20;
export const MESSAGE_MAX_ATTACHMENTS = 10;
export const MESSAGE_MAX_BYTES = 25 << 20;
export const USER_QUOTA = { files: 300, bytes: 500 << 20 };
/** An upload no message used within a day is removed on the user's next upload. */
const UNUSED_TTL_MS = 24 * 60 * 60_000;
const MAX_NAME = 200;

export type AttachmentKind = "image" | "pdf" | "text";

const TEXT_TYPES = new Set([
  "application/json", "application/xml", "application/javascript", "application/typescript", "application/x-yaml",
  "application/yaml", "application/toml", "application/x-sh", "application/sql", "application/graphql",
]);

const startsWith = (bytes: Uint8Array, prefix: Array<number>): boolean => prefix.every((value, i) => bytes[i] === value);

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCodePoint(...bytes.subarray(from, to));

/** What the bytes are. The declared type only names a text file more precisely; it never makes binary text. */
export function classify(bytes: Uint8Array, declared: string): { kind: AttachmentKind; mediaType: string } | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) {return { kind: "image", mediaType: "image/png" };}
  if (startsWith(bytes, [0xFF, 0xD8, 0xFF])) {return { kind: "image", mediaType: "image/jpeg" };}
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) {return { kind: "image", mediaType: "image/gif" };}
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {return { kind: "image", mediaType: "image/webp" };}
  if (bytes.length >= 5 && ascii(bytes, 0, 5) === "%PDF-") {return { kind: "pdf", mediaType: "application/pdf" };}
  if (bytes.includes(0)) {return null;}
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  const type = declared.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const mediaType = type.startsWith("text/") || TEXT_TYPES.has(type) ? type : "text/plain";
  return { kind: "text", mediaType };
}

/** The file's own name, without folders or control characters. */
export function displayName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const name = base.replaceAll(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!name || name === "." || name === "..") {throw fieldError("file", "needs a file name");}
  return name.length > MAX_NAME ? name.slice(name.length - MAX_NAME) : name;
}

/** The name the file gets in the workspace: ASCII, no leading dot, prefixed so two files never collide. */
export function workspaceName(name: string, index: number): string {
  const safe = name.replaceAll(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(-100) || "file";
  return `${index + 1}-${safe}`;
}

/** The ids a message names in `attachments`: at most ten distinct UUIDs. */
export function attachmentIds(value: unknown): Array<string> {
  if (value === undefined || value === null) {return [];}
  if (!Array.isArray(value)) {throw fieldError("attachments", "must be a list of attachment ids");}
  const ids: Array<string> = [];
  for (const item of value) {
    const id = typeof item === "string" ? parseUuid(item) : null;
    if (!id) {throw fieldError("attachments", "must be a list of attachment ids");}
    if (!ids.includes(id)) {ids.push(id);}
  }
  if (ids.length > MESSAGE_MAX_ATTACHMENTS) {throw fieldError("attachments", `at most ${MESSAGE_MAX_ATTACHMENTS} files per message`);}
  return ids;
}

/** Reads the multipart `file` part of an upload. */
export async function readUpload(bytes: Uint8Array, contentType: string): Promise<{ name: string; declared: string; content: Uint8Array }> {
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "send the file as multipart/form-data with a file part");
  }
  let form: FormData;
  try {
    form = await new Request("https://code-api.internal/upload", {
      method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(bytes),
    }).formData();
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid multipart body");
  }
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required");}
  if (file.size > ATTACHMENT_MAX_BYTES) {throw new HttpError(413, "PAYLOAD_TOO_LARGE", "a file can be at most 10 MiB");}
  const content = new Uint8Array(await file.arrayBuffer());
  if (content.byteLength === 0) {throw fieldError("file", "is empty");}
  return { name: displayName(file.name), declared: file.type || "", content };
}

/** Stores one upload for `userId` and returns what the app shows for it. */
export async function storeUpload(store: SessionStore, userId: string, bytes: Uint8Array, contentType: string, now: Date): Promise<AttachmentMeta> {
  const upload = await readUpload(bytes, contentType);
  const type = classify(upload.content, upload.declared);
  if (!type) {throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "attach an image (png, jpeg, gif, webp), a PDF, or a text file");}
  await store.deleteUnusedAttachments(userId, new Date(now.getTime() - UNUSED_TTL_MS).toISOString());
  const usage = await store.attachmentUsage(userId);
  if (usage.files >= USER_QUOTA.files || usage.bytes + upload.content.byteLength > USER_QUOTA.bytes) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "upload quota exceeded", { reason: "UPLOAD_QUOTA", maxFiles: USER_QUOTA.files, maxBytes: USER_QUOTA.bytes });
  }
  return store.insertAttachment({
    id: crypto.randomUUID(),
    ownerUserId: userId,
    name: upload.name,
    mediaType: type.mediaType,
    kind: type.kind,
    content: upload.content,
    at: now.toISOString(),
  });
}

/**
 * Checks that every id is the user's and not used by another message or session, and that together
 * they fit one message. Returns them in the order given.
 */
export async function usableAttachments(store: SessionStore, userId: string, sessionId: string, ids: Array<string>): Promise<Array<AttachmentMeta>> {
  if (!ids.length) {return [];}
  const found = await store.findAttachments(userId, ids);
  const byId = new Map(found.map((item) => [item.id, item]));
  const out: Array<AttachmentMeta> = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item || item.messageId || (item.sessionId && item.sessionId !== sessionId)) {
      throw new HttpError(400, "VALIDATION_ERROR", "an attachment was not found or is already used", { field: "attachments", id });
    }
    out.push(item);
  }
  if (out.reduce((sum, item) => sum + item.sizeBytes, 0) > MESSAGE_MAX_BYTES) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "attachments on one message can be at most 25 MiB in total");
  }
  return out;
}

export function presentAttachment(item: AttachmentMeta) {
  return { id: item.id, name: item.name, mediaType: item.mediaType, kind: item.kind, sizeBytes: item.sizeBytes, createdAt: item.createdAt };
}
