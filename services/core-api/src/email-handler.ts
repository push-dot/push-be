import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import type { Query } from "./db.ts";
import { handle } from "./handler.ts";
import type { CoreEnv } from "./handler.ts";
import { sha256Hex } from "./http.ts";
import { errorForLog } from "./error-log.ts";

/** Cloudflare's ForwardableEmailMessage, narrowed to what the inbound path uses. */
export interface InboundEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: globalThis.Headers;
  readonly raw: ReadableStream;
  readonly rawSize: number;
  setReject(reason: string): void;
}

type HeaderMap = Record<string, string>;
type Part = { headers: HeaderMap; body: string };

const MAX_RAW_BYTES = 2_000_000;
const MAX_BODY_CHARS = 200_000;
const AUTHSERV_ID = "mx.cloudflare.net";
const AUTHSERV_START = /(?:^|,\s*)([a-z0-9.-]+\.[a-z]{2,});/gi;

// shortcut: authserv-id mx.cloudflare.net taken from Cloudflare docs; confirm on a staging mail before turning the production flag on
export const senderVerified = (header: string | null): boolean => {
  if (!header) {return false;}
  const starts = [...header.matchAll(AUTHSERV_START)];
  const blocks = starts.map((match, i) => ({
    authservId: match[1].toLowerCase(),
    body: header.slice(match.index, i + 1 < starts.length ? starts[i + 1].index : header.length),
  }));
  const trusted = blocks.filter((block) => block.authservId === AUTHSERV_ID);
  return trusted.length === 1
    && /\bdkim=pass\b/i.test(trusted[0].body)
    && /\bdmarc=pass\b/i.test(trusted[0].body);
};

const parseHeaders = (block: string) => {
  const headers: HeaderMap = {};
  let last = "";
  for (const line of block.split("\n")) {
    if (/^[ \t]/.test(line) && last) {
      headers[last] += " " + line.trim();
      continue;
    }
    const at = line.indexOf(":");
    if (at <= 0) {continue;}
    last = line.slice(0, at).trim().toLowerCase();
    headers[last] = line.slice(at + 1).trim();
  }
  return headers;
};

const splitPart = (raw: string): Part => {
  const text = raw.replace(/^\r?\n/, "");
  const at = text.indexOf("\n\n");
  if (at < 0) {return { headers: {}, body: text };}
  return { headers: parseHeaders(text.slice(0, at)), body: text.slice(at + 2) };
};

const decodeBytes = (binary: string, charset: string): string => {
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  try {
    return new TextDecoder(charset || "utf8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
};

const decodeBody = (body: string, encoding: string, charset: string): string => {
  const kind = encoding.trim().toLowerCase();
  if (kind === "base64") {
    try {
      return decodeBytes(atob(body.replaceAll(/\s+/g, "")), charset);
    } catch {
      return "";
    }
  }
  if (kind === "quoted-printable") {
    const bytes = body
      .replaceAll(/=\r?\n/g, "")
      .replaceAll(/=([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    return decodeBytes(bytes, charset);
  }
  return body;
};

const charsetOf = (contentType: string): string => {
  const match = /charset="?([^";\s]+)"?/i.exec(contentType);
  return match ? match[1] : "utf8";
};

const stripHtml = (html: string): string =>
  html.replaceAll(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replaceAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();

const textOfPart = (part: Part): string => {
  const contentType = part.headers["content-type"] || "text/plain";
  const charset = charsetOf(contentType);
  const encoding = part.headers["content-transfer-encoding"] || "";
  if (/^multipart\//i.test(contentType)) {
    const boundary = /boundary="?([^";\n]+)"?/i.exec(contentType)?.[1];
    if (!boundary) {return "";}
    const pieces = part.body.split("--" + boundary);
    let html = "";
    for (const piece of pieces) {
      if (!piece.trim() || piece.trim() === "--") {continue;}
      const child = splitPart(piece.replace(/\r?\n--$/, ""));
      const childType = child.headers["content-type"] || "text/plain";
      const text = textOfPart(child);
      if (!text) {continue;}
      if (/^text\/plain/i.test(childType)) {return text;}
      if (/^text\/html/i.test(childType)) {html = text;}
    }
    return html;
  }
  const decoded = decodeBody(part.body, encoding, charset);
  if (/^text\/html/i.test(contentType)) {return stripHtml(decoded);}
  if (/^text\//i.test(contentType)) {return decoded.trim();}
  return "";
};

/** The text a person would read, from a raw RFC 5322 message. */
export const extractEmailText = (raw: string): string => {
  const text = raw.replaceAll("\r\n", "\n");
  const at = text.indexOf("\n\n");
  const part: Part = at < 0
    ? { headers: {}, body: text }
    : { headers: parseHeaders(text.slice(0, at)), body: text.slice(at + 2) };
  return textOfPart(part).slice(0, MAX_BODY_CHARS);
};

/**
 * Email Routing entry. It calls the same internal route a separate Email Worker would call, so
 * splitting this into its own worker later changes only this file.
 */
export const handleInboundEmail = async (
  message: InboundEmailMessage,
  env: CoreEnv,
  deps: { query: Query },
): Promise<void> => {
  if (env.EMAIL_INBOUND_ENABLED !== "true") {return;}
  const secret = (env.EMAIL_INBOUND_SECRET || "").trim();
  if (!secret) {return;}
  let text = "";
  if (message.rawSize <= MAX_RAW_BYTES) {
    try {
      text = maskSensitiveNumbers(extractEmailText(await new Response(message.raw).text()));
    } catch (error) {
      console.error(`inbound mail text not read: ${errorForLog(error)}`);
      text = "";
    }
  }
  const subject = message.headers.get("subject") || "";
  const rawMessageId = message.headers.get("message-id");
  const messageId = rawMessageId && rawMessageId.trim()
    ? rawMessageId
    : `sha256:${await sha256Hex(
      [message.from, message.to, message.headers.get("date") ?? "", subject, text].join("\n"),
    )}`;
  const body = {
    alias: message.to,
    sender: message.from,
    subject,
    snippet: text.slice(0, 500),
    bodyText: text,
    messageId,
    senderVerified: senderVerified(message.headers.get("authentication-results")),
    receivedAt: new Date().toISOString(),
  };
  const request = new Request("https://core.internal/api/v1/internal/email/inbound", {
    method: "POST",
    headers: { "content-type": "application/json", "x-push-email-secret": secret },
    body: JSON.stringify(body),
  });
  const response = await handle(request, env, deps);
  if (response.status === 404) {message.setReject("unknown recipient");}
};