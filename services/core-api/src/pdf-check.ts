import { isNotRead, notReadMessage, scannedPageMessage } from "../../../packages/contracts/src/upload-messages.ts";
import type { NotRead } from "../../../packages/contracts/src/upload-messages.ts";
import { checkedKinds } from "../../../packages/contracts/src/sensitive-kinds.ts";
import type { SensitiveKind } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { HttpError, data } from "./http.ts";
import { readsPictures } from "./picture-check.ts";
import { langOf } from "./reply-lang.ts";
import { unreadable } from "./upload-rules.ts";
import { readObject } from "./routes/recruiting-shared.ts";
import type { Ctx } from "./types.ts";

export const PDF_CHECK = "/api/v1/internal/pdf-check";
const TIMEOUT_MS = 40_000;
// With the picture reader the AI service also reads pages and pictures, for up to 60 s.
const WITH_PICTURES_MS = 100_000;

export interface PdfCheck {
  readable: boolean;
  /** At least one page is a picture of text. */
  scannedPage: boolean;
  /** It holds a sensitive number of any kind. */
  residentNumber: boolean;
  kinds: Array<SensitiveKind>;
  /** A file is inside, which nobody has read. An AI service from before the key answers none. */
  holdsFiles: boolean;
  /** The masked text, only with residentNumber or holdsFiles: all that may be kept then. */
  text: string | null;
  /** All text of a file kept whole whose scanned pages the picture reader read; else null. */
  scanText: string | null;
  /** Why the file was not read whole; the fields above then say nothing about it. */
  notRead: NotRead | null;
}

const CONTENT_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;
export type DocumentKind = keyof typeof CONTENT_TYPES;

const unavailable = (): HttpError =>
  new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the file could not be checked right now", { retryAfterSec: 5 });

/** Asks the AI service, which reads PDF and DOCX, what this file holds. No answer refuses the upload, so nothing unchecked is stored. */
export const checkDocument = async (ctx: Ctx, kind: DocumentKind, bytes: Uint8Array<ArrayBuffer>): Promise<PdfCheck> => {
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {throw unavailable();}
  const headers = new Headers({ "content-type": CONTENT_TYPES[kind], "x-push-internal": "1", "x-request-id": ctx.rid });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  const answer: unknown = await (ctx.deps.fetch ?? fetch)(`${origin}/internal/${kind}/check`, {
    method: "POST", headers, body: bytes, signal: AbortSignal.timeout(readsPictures(ctx.env, ctx.now) ? WITH_PICTURES_MS : TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  const found = typeof answer === "object" && answer !== null && "data" in answer ? answer.data : null;
  if (typeof found !== "object" || found === null || !("readable" in found) || typeof found.readable !== "boolean"
    || !("scannedPage" in found) || typeof found.scannedPage !== "boolean"
    || !("residentNumber" in found) || typeof found.residentNumber !== "boolean"
    || !("notRead" in found) || (found.notRead !== null && !isNotRead(found.notRead))) {throw unavailable();}
  const text = "text" in found && typeof found.text === "string" ? found.text : null;
  const holdsFiles = "holdsFiles" in found && found.holdsFiles === true;
  if ((found.residentNumber || holdsFiles) && text === null) {throw unavailable();}
  const kinds = checkedKinds("kinds" in found ? found.kinds : undefined, found.residentNumber);
  const scanText = "scanText" in found && typeof found.scanText === "string" ? found.scanText : null;
  return { scanText, readable: found.readable, scannedPage: found.scannedPage, residentNumber: found.residentNumber, kinds, holdsFiles, text, notRead: found.notRead };
};

const refused = (ctx: Ctx, reason: NotRead | "SCANNED_PAGE"): HttpError => {
  const language = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  return new HttpError(422, "UNREADABLE_SOURCE", reason === "SCANNED_PAGE" ? scannedPageMessage(language) : notReadMessage(reason, language),
    { field: "file", textQuality: "UNREADABLE", reason });
};

/** The check of an upload: a file that was not read whole is refused. */
export const checkWholeDocument = async (ctx: Ctx, kind: DocumentKind, bytes: Uint8Array<ArrayBuffer>): Promise<PdfCheck> => {
  const found = await checkDocument(ctx, kind, bytes);
  if (found.notRead) {throw refused(ctx, found.notRead);}
  return found;
};

/** For a file as it was sent: every page of it has been looked at, and there is text to keep. */
export const checkUploadedDocument = async (ctx: Ctx, kind: DocumentKind, bytes: Uint8Array<ArrayBuffer>): Promise<PdfCheck> => {
  const found = await checkWholeDocument(ctx, kind, bytes);
  if (found.scannedPage) {throw refused(ctx, "SCANNED_PAGE");}
  if (!found.readable) {throw unreadable("file");}
  return found;
};

/** POST /api/v1/internal/pdf-check {pdf: base64}: the same check for code-api, which cannot reach the AI service. */
export const answerPdfCheck = async (ctx: Ctx): Promise<Response> => {
  const { pdf } = await readObject(ctx.request);
  if (typeof pdf !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "pdf" });}
  return data(200, await checkDocument(ctx, "pdf", Uint8Array.from(atob(pdf), (char) => char.charCodeAt(0))), ctx.rid);
};
