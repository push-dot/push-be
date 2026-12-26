/**
 * The rules every core upload follows: a size limit per kind, a file type read from the bytes (the
 * declared MIME type is not trusted), and one storage quota per person across every kind of file.
 */
import { one } from "./db.ts";
import type { Query } from "./db.ts";
import { HttpError } from "./http.ts";
import { planTier } from "./jobs/config.ts";
import { employerPlanOf } from "./routes/billing.ts";
import { ignored } from "./ignored.ts";

/** Sources and employer conversation attachments. */
export const DOCUMENT_MAX_BYTES = 20 << 20;
export const IMAGE_MAX_BYTES = 10 << 20;
/** Multipart framing and the text a phone read from a scan (DEVICE_TEXT_MAX_CHARS); a file at the limit still fits. The gateway allows the same. */
export const FORM_OVERHEAD_BYTES = 512 << 10;
export const DEVICE_TEXT_MAX_CHARS = 100_000;

export const declaredTooLarge = (request: Request, maxFileBytes: number): boolean =>
  Number(request.headers.get("content-length") || 0) > maxFileBytes + FORM_OVERHEAD_BYTES;

/** Bytes one person may keep, by plan. BASIC is an employer tier and gets PRO's room. */
export const STORAGE_QUOTA_BYTES = { FREE: 200 << 20, BASIC: 1 << 30, PRO: 1 << 30, ULTRA: 5 * 2 ** 30 } as const;
/** Bytes a company's conversation attachments may take: any paid plan (BASIC, PRO, ULTRA) or none. */
export const COMPANY_STORAGE_QUOTA_BYTES = { PAID: 5 * 2 ** 30, UNPAID: 200 << 20 } as const;

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

const startsWith = (bytes: Uint8Array, prefix: Array<number>): boolean => prefix.every((value, i) => bytes[i] === value);

const HEIC_BRANDS = new Set(["heic", "heix", "heif", "mif1", "msf1"]);

/** jpeg, png, webp or heic, or null. */
export const sniffImage = (b: Uint8Array): string | null => {
  if (startsWith(b, [0xff, 0xd8, 0xff])) {return "image/jpeg";}
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {return "image/png";}
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {return "image/webp";}
  if (b.length >= 12 && ascii(b, 4, 8) === "ftyp" && HEIC_BRANDS.has(ascii(b, 8, 12))) {return "image/heic";}
  return null;
};

export const isPdf = (b: Uint8Array): boolean => b.length >= 5 && ascii(b, 0, 5) === "%PDF-";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
/** The check that looks at a file of this type before it is stored, or null. */
export const documentKind = (mime: string): "pdf" | "docx" | null => {
  if (mime === "application/pdf") {return "pdf";}
  return mime === DOCX ? "docx" : null;
};

/** The name of the masked text that is kept in place of a file with a resident registration number. */
export const maskedTextName = (fileName: string): string => fileName.replace(/\.[^.]{1,5}$/, "") + ".txt";

export const unreadable = (field: string): HttpError =>
  new HttpError(422, "UNREADABLE_SOURCE", "the source has no readable text", { field, textQuality: "UNREADABLE" });

export const fileNotChecked = (language: string, sourceId: string): HttpError => new HttpError(409, "FILE_NOT_CHECKED", language === "en"
  ? "We are still checking this file. Please try again in a moment." : "파일을 확인하고 있어요. 잠시 뒤에 다시 해 주세요.", { sourceId });

const DOCX_PART = [...new TextEncoder().encode("word/document.xml")];

const contains = (hay: Uint8Array, needle: Array<number>): boolean => {
  for (let i = hay.indexOf(needle[0]); i !== -1 && i <= hay.length - needle.length; i = hay.indexOf(needle[0], i + 1)) {
    if (needle.every((value, j) => hay[i + j] === value)) {return true;}
  }
  return false;
};

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const EUCKR = new TextDecoder("euc-kr", { fatal: true });
const UTF8_ENCODER = new TextEncoder();

// A document that opens as HTML/XML, or active markup anywhere in the text. Inline tags such as
// <div>, <br>, <a>, <img> are ordinary markdown/text and stay allowed.
const HTML_DOCUMENT = /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<\?xml\b|<svg\b)/i;
const ACTIVE_HTML = /<\s*(?:script|iframe|object|embed)\b/i;
const isHtml = (text: string): boolean => HTML_DOCUMENT.test(text.trimStart()) || ACTIVE_HTML.test(text);

const hasBinaryControls = (b: Uint8Array): boolean => {
  for (const byte of b) {
    if (byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d) {continue;}
    if (byte < 0x20 || byte === 0x7f) {return true;}
  }
  return false;
};

type DecodedText = { text: string; utf8: boolean };

const decodeText = (b: Uint8Array): DecodedText | null => {
  if (b.includes(0) || hasBinaryControls(b)) {return null;}
  try {
    return { text: UTF8.decode(b), utf8: true };
  } catch {
    ignored("not UTF-8: euc-kr is next, which in WHATWG is Windows-949 and covers CP949/UHC");
  }
  try {
    return { text: EUCKR.decode(b), utf8: false };
  } catch {
    return null;
  }
};

const isText = (b: Uint8Array): boolean => {
  const decoded = decodeText(b);
  return decoded !== null && !isHtml(decoded.text);
};

/** UTF-8 bytes for a text upload: the original bytes when already UTF-8, otherwise CP949/EUC-KR decoded and re-encoded. */
export const normalizeText = (b: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> | null => {
  const decoded = decodeText(b);
  if (decoded === null || isHtml(decoded.text)) {return null;}
  return decoded.utf8 ? b : UTF8_ENCODER.encode(decoded.text);
};

/**
 * pdf, docx (a zip holding word/document.xml) or UTF-8 text, or null. The declared type only tells
 * markdown from plain text.
 */
export const sniffDocument = (b: Uint8Array, declared: string): string | null => {
  if (isPdf(b)) {return "application/pdf";}
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04]) && contains(b, DOCX_PART)) {return DOCX;}
  if (isText(b)) {return declared === "text/markdown" ? "text/markdown" : "text/plain";}
  return null;
};

export const claimsPdfOrWord = (fileName: string, declared: string): boolean =>
  /\.(?:pdf|docx?)$/i.test(fileName) || ["application/pdf", "application/msword", DOCX].includes(declared);

const MIN_TEXT_CHARS = 20;

/** The same rule as services/ai/src/app/ingest/text_quality.py: enough characters, hardly any that show nothing. */
export const isReadableText = (text: string): boolean => {
  const chars = Array.from(text.replaceAll(/\s/gu, ""));
  const share = (pattern: RegExp): number => chars.filter((char) => pattern.test(char)).length / chars.length;
  return chars.length >= MIN_TEXT_CHARS && share(/\p{C}/u) <= 0.05 && share(/\uFFFD/u) <= 0.01;
};

// One person's bytes: their sources, the application files and bin snapshots that point at them,
// their images and their Code attachments. Rows sharing an object key (or, before R2, copies of the
// same source) count once. Employer conversation attachments count against the company instead.
const STORAGE_USAGE = `WITH owned (k, bytes) AS (
    SELECT COALESCE(s.object_key, 'source:' || s.id), s.size FROM sources s WHERE s.user_id = $1
    UNION ALL SELECT COALESCE(f.object_key, 'source:' || COALESCE(f.source_id, f.id)), f.size
      FROM application_files f JOIN applications a ON a.id = f.application_id WHERE a.user_id = $1
    UNION ALL SELECT COALESCE(b.snapshot->>'object_key', 'source:' || b.id), (b.snapshot->>'size')::bigint
      FROM material_bin b WHERE b.user_id = $1 AND b.kind = 'file'
    UNION ALL SELECT COALESCE(i.object_key, 'image:' || i.key), i.size
      FROM upload_images i WHERE i.user_id = $1
    UNION ALL SELECT x.object_key, x.size_bytes FROM code.code_attachments x WHERE x.owner_user_id = $1)
  SELECT (SELECT plan FROM users WHERE id = $1) AS plan,
    (SELECT COALESCE(sum(bytes), 0) FROM (SELECT max(bytes) AS bytes FROM owned GROUP BY k) d)::bigint AS used_bytes`;

export interface StorageUsage {
  limitBytes: number;
  usedBytes: number;
}

export const storageUsage = async (q: Query, userId: string): Promise<StorageUsage> => {
  const row = await one(q, STORAGE_USAGE, [userId]);
  return { limitBytes: STORAGE_QUOTA_BYTES[planTier(row?.plan)], usedBytes: Number(row?.used_bytes ?? 0) };
};

// companies.plan is NULL once a subscription lapses (toss-billing.ts), so a set plan means paid.
const COMPANY_USAGE = `SELECT (SELECT plan FROM companies WHERE id = $1) AS plan,
    (SELECT COALESCE(sum(bytes), 0) FROM (SELECT max(c.size) AS bytes
      FROM conversation_attachments c WHERE c.company_id = $1 GROUP BY COALESCE(c.object_key, 'attachment:' || c.id)) d)::bigint AS used_bytes`;

export const companyStorageUsage = async (q: Query, companyId: string): Promise<StorageUsage> => {
  const row = await one(q, COMPANY_USAGE, [companyId]);
  const limitBytes = employerPlanOf(row?.plan) === null ? COMPANY_STORAGE_QUOTA_BYTES.UNPAID : COMPANY_STORAGE_QUOTA_BYTES.PAID;
  return { limitBytes, usedBytes: Number(row?.used_bytes ?? 0) };
};

const assertRoom = (usage: StorageUsage, incomingBytes: number): void => {
  if (usage.usedBytes + incomingBytes > usage.limitBytes) {
    throw new HttpError(413, "STORAGE_QUOTA_EXCEEDED", "storage quota exceeded", { limitBytes: usage.limitBytes, usedBytes: usage.usedBytes });
  }
};

/** 413 STORAGE_QUOTA_EXCEEDED when `incomingBytes` more would pass the person's quota. */
export const assertStorageRoom = async (q: Query, userId: string, incomingBytes: number): Promise<void> => {
  assertRoom(await storageUsage(q, userId), incomingBytes);
};

/** 413 STORAGE_QUOTA_EXCEEDED when `incomingBytes` more would pass the company's attachment pool. */
export const assertCompanyStorageRoom = async (q: Query, companyId: string, incomingBytes: number): Promise<void> => {
  assertRoom(await companyStorageUsage(q, companyId), incomingBytes);
};
