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
  if (name.trim() === "" || Array.from({ length: name.length }, (_, i) => name.charCodeAt(i)).some((code) => code < 0x20 || code === 0x7f)) {throw fieldError("X-File-Name", "must be a file name");}
  return name;
};

export const rawMimeType = (request: Request): string =>
  (request.headers.get("content-type") ?? "").trim().toLowerCase() || "application/octet-stream";

export const withRawUploadMeta = (request: Request, body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
  const meta = new TextEncoder().encode(JSON.stringify([
    new URL(request.url).searchParams.get("kind"),
    request.headers.get(FILE_NAME_HEADER),
    request.headers.get("content-type"),
  ]));
  const out = new Uint8Array(4 + meta.length + body.length);
  new DataView(out.buffer).setUint32(0, meta.length);
  out.set(meta, 4);
  out.set(body, 4 + meta.length);
  return out;
};
