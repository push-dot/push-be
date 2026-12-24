import { HttpError, data } from "./http.ts";
import { readObject } from "./routes/recruiting-shared.ts";
import type { Ctx } from "./types.ts";

export const PDF_CHECK = "/api/v1/internal/pdf-check";
const TIMEOUT_MS = 40_000;

export interface PdfCheck {
  readable: boolean;
  /** At least one page is a picture of text. */
  scannedPage: boolean;
  residentNumber: boolean;
  /** The masked text, only with residentNumber. */
  text: string | null;
}

const unavailable = (): HttpError =>
  new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the PDF could not be checked right now", { retryAfterSec: 5 });

/** Asks the AI service, which reads PDFs, what this one holds. No answer refuses the upload, so nothing unchecked is stored. */
export const checkPdf = async (ctx: Ctx, bytes: Uint8Array<ArrayBuffer>): Promise<PdfCheck> => {
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {throw unavailable();}
  const headers = new Headers({ "content-type": "application/pdf", "x-push-internal": "1", "x-request-id": ctx.rid });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  const answer: unknown = await (ctx.deps.fetch ?? fetch)(origin + "/internal/pdf/check", {
    method: "POST", headers, body: bytes, signal: AbortSignal.timeout(TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  const found = typeof answer === "object" && answer !== null && "data" in answer ? answer.data : null;
  if (typeof found !== "object" || found === null || !("readable" in found) || typeof found.readable !== "boolean"
    || !("scannedPage" in found) || typeof found.scannedPage !== "boolean"
    || !("residentNumber" in found) || typeof found.residentNumber !== "boolean") {throw unavailable();}
  const text = "text" in found && typeof found.text === "string" ? found.text : null;
  if (found.residentNumber && text === null) {throw unavailable();}
  return { readable: found.readable, scannedPage: found.scannedPage, residentNumber: found.residentNumber, text };
};

/** POST /api/v1/internal/pdf-check {pdf: base64}: the same check for code-api, which cannot reach the AI service. */
export const answerPdfCheck = async (ctx: Ctx): Promise<Response> => {
  const { pdf } = await readObject(ctx.request);
  if (typeof pdf !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "pdf" });}
  return data(200, await checkPdf(ctx, Uint8Array.from(atob(pdf), (char) => char.charCodeAt(0))), ctx.rid);
};
