import { HttpError, fieldError } from "./http.ts";

const FILE_NAME_HEADER = "x-file-name";
const ENCODED_NAME = /^(?:utf-8'[A-Za-z0-9-]*')?([\u0021-\u007e]+)$/i;

export const tooLarge = (): HttpError => new HttpError(413, "PAYLOAD_TOO_LARGE", "request body too large");

export const isMultipart = (request: Request): boolean =>
  (request.headers.get("content-type") ?? "").trim().toLowerCase().startsWith("multipart/form-data");

export const readCapped = async (request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> => {
  if (Number(request.headers.get("content-length") || 0) > maxBytes) {throw tooLarge();}
  if (!request.body) {return new Uint8Array(0);}
  const reader = request.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {break;}
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
};

export const fileNameHeader = (request: Request): string => {
  const raw = request.headers.get(FILE_NAME_HEADER);
  if (raw === null) {throw fieldError("X-File-Name", "required");}
  const match = ENCODED_NAME.exec(raw.trim());
  if (!match) {throw fieldError("X-File-Name", "must be percent-encoded UTF-8");}
  let name: string;
  try { name = decodeURIComponent(match[1]); } catch { throw fieldError("X-File-Name", "must be percent-encoded UTF-8"); }
  return checkedFileName(name, "X-File-Name");
};

export const checkedFileName = (name: string, field: string): string => {
  if (name.trim() === "" || Array.from({ length: name.length }, (_, i) => name.charCodeAt(i)).some((code) => code < 0x20 || code === 0x7f)) {throw fieldError(field, "must be a file name");}
  if (name.length > MAX_FILE_NAME_CHARS) {throw fieldError(field, "must be at most 200 characters");}
  return name;
};

const MAX_FILE_NAME_CHARS = 200;

export const mimeBody = (value: string | null): string =>
  (value ?? "").split(";", 1)[0].trim().toLowerCase() || "application/octet-stream";

export const rawMimeType = (request: Request): string => mimeBody(request.headers.get("content-type"));

const hashableFileName = (request: Request): string | null => {
  try { return fileNameHeader(request); } catch { return request.headers.get(FILE_NAME_HEADER); }
};

export const rawUploadFingerprint = (request: Request, bodyHash: string): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify([
    new URL(request.url).searchParams.get("kind"),
    hashableFileName(request),
    rawMimeType(request),
    bodyHash,
  ]));
