/**
 * HTTP helpers shared by the gateway routes. Response bytes match the
 * previous single-module handler.
 */

import errorCodes from "../../../packages/contracts/error-codes.json" with { type: "json" };
import { pyJson } from "./time.ts";
import { weakEtag } from "./middleware/cache.ts";
import type { FrontEnv, Query } from "./types.ts";

type Sentence = { ko: string; en: string };
const CODES: Record<string, Sentence & { reasons?: Record<string, Sentence> }> = errorCodes;
/** The sentence of details.reason when the code has one of its own for it. */
const reasonOf = (code: string, details: unknown): Sentence | undefined =>
  typeof details === "object" && details !== null && "reason" in details && typeof details.reason === "string"
    ? CODES[code]?.reasons?.[details.reason] : undefined;
const DAY_MS = 24 * 60 * 60 * 1000;
const KST_MS = 9 * 60 * 60 * 1000;
/** details.retryAt as a Korean clock time, rounded up to the minute, today or tomorrow. Undefined for anything else. */
const retryTime = (details: unknown, lang: "ko" | "en", nowMs: number): string | undefined => {
  if (typeof details !== "object" || details === null || !("retryAt" in details) || typeof details.retryAt !== "string") {return undefined;}
  const at = Math.ceil(Date.parse(details.retryAt) / 60_000) * 60_000 + KST_MS;
  const days = Math.floor(at / DAY_MS) - Math.floor((nowMs + KST_MS) / DAY_MS);
  if (days !== 0 && days !== 1) {return undefined;}
  const time = new Date(at);
  const hour = time.getUTCHours();
  const clock = `${hour % 12 || 12}:${String(time.getUTCMinutes()).padStart(2, "0")}`;
  if (lang === "ko") {return `${days ? "내일 " : ""}${hour < 12 ? "오전" : "오후"} ${clock}`;}
  const minutes = Math.max(1, Math.ceil((Date.parse(details.retryAt) - nowMs) / 60_000));
  if (minutes < 60) {return minutes === 1 ? "in 1 minute" : `in ${minutes} minutes`;}
  const hours = Math.ceil(minutes / 60);
  return hours === 1 ? "in 1 hour" : `in ${hours} hours`;
};
/** A reason's own sentence with its time filled in, or the sentence of the code. */
const sentenceOf = (code: string, details: unknown, lang: "ko" | "en", nowMs = Date.now()): string => {
  const general = (CODES[code] ?? CODES.INTERNAL)[lang];
  const own = reasonOf(code, details)?.[lang];
  if (!own?.includes("{time}")) {return own ?? general;}
  const time = retryTime(details, lang, nowMs);
  return time ? own.replace("{time}", time) : general;
};
const userMessageOf = (code: string, details?: unknown): string => sentenceOf(code, details, "ko");

export type Lang = "ko" | "en";
export const langOf = (acceptLanguage: string | null, userLocale: string | null | undefined): Lang => {
  const first = (acceptLanguage ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (first.startsWith("ko")) {return "ko";}
  if (first === "" || first.startsWith("*")) {return (userLocale ?? "").toLowerCase().startsWith("en") ? "en" : "ko";}
  return "en";
};
const localeOfRequest = new WeakMap<Request, string>();
export const rememberLocale = (request: Request, locale: string): void => { localeOfRequest.set(request, locale); };
export const requestLang = (request: Request): Lang =>
  langOf(request.headers.get("accept-language"), localeOfRequest.get(request));
/** English requests get the en sentence, and a reason with its own sentence gets it in both languages; every other body is returned unchanged. */
export async function localizeError(response: Response, lang: Lang): Promise<Response> {
  if (response.status < 400 || (lang === "ko" && response.status !== 402)) {return response;}
  if (!(response.headers.get("content-type") || "").includes("application/json")) {return response;}
  const body: unknown = await response.clone().json().catch(() => null);
  if (typeof body !== "object" || body === null || !("error" in body)) {return response;}
  const err: unknown = body.error;
  if (typeof err !== "object" || err === null || !("code" in err) || typeof err.code !== "string") {return response;}
  const reason = reasonOf(err.code, "details" in err ? err.details : null);
  if (lang === "ko" && !reason) {return response;}
  const details = "details" in err ? err.details : null;
  const text = JSON.stringify({ ...body, error: { ...err, userMessage: sentenceOf(err.code, details, lang) } });
  const headers = new Headers(response.headers);
  headers.set("content-length", String(new TextEncoder().encode(text).byteLength));
  return new Response(text, { status: response.status, headers });
}

type Row = Awaited<ReturnType<Query>>[number];
const isRow = (item: unknown): item is Row => typeof item === "object" && item !== null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const ALLOWED_ORIGINS = new Set([
  "tauri://localhost", "http://tauri.localhost", "https://tauri.localhost",
  "https://push-fo-web.youngjoon568.workers.dev",
  "https://push.devcyjoon.tech",
  "https://personal.push.devcyjoon.tech",
  "https://company.push.devcyjoon.tech",
]);
const ALLOWED_HEADERS = new Set([
  "origin", "content-type", "accept", "authorization",
  "idempotency-key", "last-event-id", "x-request-id", "x-csrf", "a2ui-version", "x-client-app", "x-time-zone",
]);
const PREFLIGHT_HEADERS = [
  "authorization", "content-type", "idempotency-key", "last-event-id", "x-request-id",
  "x-client-app", "x-time-zone", "a2ui-version",
];

export const USER_CACHE_CONTROL = "private, no-cache";

export function asBool(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === 1;
}

export function flag(value: string | undefined): boolean {
  const v = (value || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip")
    || request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    || "";
}

/**
 * A request that came in through the test server's own front (infra/vps/traefik/staging-front-routes.yml). The key
 * header never goes further. With the right key the caller's address is the one that front saw, in place of the
 * front's own, so limits, core and the AI service see the caller.
 */
export async function fromEntrance(request: Request, env: FrontEnv): Promise<Request> {
  const key = request.headers.get("x-push-entrance-key");
  if (key === null) {return request;}
  const headers = new Headers(request.headers);
  headers.delete("x-push-entrance-key");
  const caller = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (caller && await secretEquals(key, env.ENTRANCE_KEY || "")) {headers.set("cf-connecting-ip", caller);}
  // The new request takes over the body stream and the abort signal.
  return new Request(request, { headers });
}

const allowedOrigin = (origin: string, env: FrontEnv): boolean =>
  ALLOWED_ORIGINS.has(origin)
  || (env.EXTRA_WEB_ORIGINS ?? "").split(",").map((item) => item.trim()).includes(origin)
  || (env.APP_ENV === "development" && ORIGIN_RE.test(origin));

function corsHeaders(request: Request, env: FrontEnv): Headers {
  const headers = new Headers();
  const origin = request.headers.get("origin") || "";
  if (origin && allowedOrigin(origin, env)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-credentials", "true");
    headers.set("access-control-expose-headers", "x-request-id");
  }
  // The allow-origin header depends on Origin, so a cache must key on it either way.
  headers.set("vary", "Origin");
  return headers;
}

export function withCors(request: Request, env: FrontEnv, response: Response): Response {
  try {
    const headers = new Headers(response.headers);
    for (const [k, v] of corsHeaders(request, env)) {
      if (k.toLowerCase() === "vary") {
        const existing = headers.get("vary");
        if (!existing) {headers.set("vary", v);}
        else if (!existing.split(",").some((name) => name.trim().toLowerCase() === v.toLowerCase())) {
          headers.set("vary", `${existing}, ${v}`);
        }
      } else if (!headers.has(k)) {
        headers.set(k, v);
      }
    }
    // 204/205/304 reject a body. Copying response.body threw and the
    // Worker recorded an exception instead of returning the response.
    if (response.status === 204 || response.status === 205 || response.status === 304) {
      headers.delete("content-length");
      return new Response(null, { status: response.status, headers });
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return response;
  }
}

export function requestIdOf(request: Request): string {
  // Forwarded to core and python logs and echoed back, so only a plain token is kept.
  const rid = request.headers.get("x-request-id") || "";
  return /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : "req_" + crypto.randomUUID();
}

export function jsonResponse(status: number, body: unknown, rid: string, contentType = "application/json"): Response {
  const text = pyJson(body);
  return new Response(text, {
    status,
    headers: {
      "content-type": contentType,
      "content-length": String(new TextEncoder().encode(text).byteLength),
      "x-request-id": rid,
    },
  });
}

export function errorResponse(status: number, code: string, message: string, rid: string, details: unknown = null): Response {
  const res = jsonResponse(status, {
    error: { code, message, userMessage: userMessageOf(code, details), requestId: rid, details },
  }, rid, "application/json; charset=utf-8");
  const wait = details && typeof details === "object" && "retryAfterSec" in details ? Number(details.retryAfterSec) : Number.NaN;
  if ((status === 429 || status === 503) && Number.isFinite(wait)) {
    res.headers.set("retry-after", String(Math.ceil(wait)));
  }
  return res;
}

export const rateLimited = (rid: string, nowMs = Date.now(), message = "too many requests"): Response =>
  errorResponse(429, "RATE_LIMITED", message, rid, { retryAfterSec: Math.max(1, 60 - Math.floor(nowMs / 1000) % 60) });

export const unavailable = (rid: string): Response =>
  errorResponse(503, "TEMPORARILY_UNAVAILABLE", "upstream unavailable", rid, { retryAfterSec: 5 });

// Error bodies are small; buffer only those.
export async function finishError(res: Response, out: Headers, rid: string): Promise<Response> {
  const json = (res.headers.get("content-type") || "").includes("application/json");
  if (!json) {
    return [502, 503, 504].includes(res.status)
      ? unavailable(rid)
      : new Response(res.body, { status: res.status, headers: out });
  }
  const body: unknown = await res.json().catch(() => null);
  const err = typeof body === "object" && body !== null && "error" in body ? body.error : null;
  if (typeof err !== "object" || err === null || !("code" in err) || typeof err.code !== "string") {
    out.delete("content-length");
    return new Response(JSON.stringify(body), { status: res.status, headers: out });
  }
  const message = "message" in err ? String(err.message ?? "") : "";
  const upstreamRid = "requestId" in err ? String(err.requestId ?? rid) : rid;
  const details = "details" in err ? err.details ?? null : null;
  const fixed = errorResponse(res.status, err.code, message, upstreamRid, details);
  for (const [name, value] of out) {
    const lower = name.toLowerCase();
    if (["content-type", "content-length", "retry-after"].includes(lower)) {continue;}
    // Iteration yields each set-cookie on its own; set() would keep only the last one.
    if (lower === "set-cookie") {fixed.headers.append(name, value);} else {fixed.headers.set(name, value);}
  }
  if (!fixed.headers.has("retry-after")) {
    const retryAfter = out.get("retry-after");
    if (retryAfter) {fixed.headers.set("retry-after", retryAfter);}
  }
  return fixed;
}

export function fieldError(field: string, message: string, rid: string): Response {
  return errorResponse(400, "VALIDATION_ERROR", message, rid, { field });
}

export function conditional(body: string, request: Request, rid: string, cacheControl: string): Response {
  const etag = weakEtag(body);
  const headers = new Headers({
    etag,
    "cache-control": cacheControl,
    vary: "Authorization",
    "x-request-id": rid,
  });
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  headers.set("content-type", "application/json");
  headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
  return new Response(body, { status: 200, headers });
}

export async function freshRead(loaded: Response, request: Request, rid: string): Promise<Response> {
  if (loaded.status !== 200) {return loaded;}
  return conditional(await loaded.text(), request, rid, USER_CACHE_CONTROL);
}

export async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares digests, so the time taken does not depend on where the inputs differ. Empty never matches. */
export async function secretEquals(got: string, want: string): Promise<boolean> {
  if (!got || !want) {return false;}
  return (await sha256Hex(got)) === (await sha256Hex(want));
}

export function parseUuid(value: string): string | null {
  if (UUID_RE.test(value)) {return value.toLowerCase();}
  if (/^[0-9a-f]{32}$/i.test(value)) {
    const h = value.toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return null;
}

export function pageLimit(url: URL, rid: string): { limit: number } | Response {
  const raw = url.searchParams.get("limit");
  if (!raw) {return { limit: 50 };}
  if (!/^[1-9]\d*$/.test(raw)) {return fieldError("limit", "must be a positive integer", rid);}
  return { limit: Math.min(Number(raw), 100) };
}
export function preflight(request: Request, env: FrontEnv): Response {
  const headers = corsHeaders(request, env);
  const allow = new Set<string>(PREFLIGHT_HEADERS);
  const requested = (request.headers.get("access-control-request-headers") || "").split(",");
  for (const header of requested) {
    const name = header.trim().toLowerCase();
    if (name && ALLOWED_HEADERS.has(name)) {allow.add(name);}
  }
  headers.set("access-control-allow-methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
  headers.set("access-control-allow-headers", [...allow].join(", "));
  headers.set("access-control-max-age", "7200");
  return new Response(null, { status: 204, headers });
}
export function jsonRows(value: unknown): Array<Row> {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw)) {return [];}
  return raw.filter(isRow);
}
export function codedError(err: unknown, rid: string): Response {
  if (typeof err === "object" && err !== null && "status" in err && "code" in err && typeof err.status === "number" && typeof err.code === "string" && err.status && err.status < 500 && err.code) {
    const message = "message" in err && typeof err.message === "string" ? err.message : "";
    return errorResponse(err.status, err.code, message || "internal error", rid);
  }
  throw err;
}
