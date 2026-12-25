/**
 * HMAC for every Code Worker request. The gateway signs after it has checked
 * the user token and the plan. core-api signs POST /internal/code/sessions.
 * A request with a missing or wrong signature is rejected.
 *
 * Canonical string, newline-joined:
 * ts, METHOD, path, query, audience, actAs, plan, idempotencyKey, nonce, bodySha256.
 */

import { storableJson } from "../../../packages/contracts/src/storable.ts";
import { timingSafeEqual } from "node:crypto";

import { HttpError, errorResponse, isJsonObject, parseUuid } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { codePlan } from "./plan.ts";

export const CODE_SIG_WINDOW_MS = 60_000;
export const MAX_BODY_BYTES = 1 << 20;
export const CODE_ATTACHMENTS_PATH = "/api/v1/code/attachments";
/** One 10 MiB file plus its multipart framing. */
export const MAX_UPLOAD_BODY_BYTES = (10 << 20) + (64 << 10);

export function maxBodyBytes(path: string): number {
  return path === CODE_ATTACHMENTS_PATH ? MAX_UPLOAD_BODY_BYTES : MAX_BODY_BYTES;
}

export type CodeAudience = "user" | "internal";

export interface CodeSignInput {
  ts: string;
  method: string;
  path: string;
  query: string;
  audience: CodeAudience;
  actAs: string;
  plan: string;
  idempotencyKey: string;
  /** Unique per request. Empty only for idempotent creates, which are not replay-tracked. */
  nonce: string;
  /** Text is signed as UTF-8; an upload is signed as its raw bytes. */
  body: string | Uint8Array;
}

export interface VerifiedCodeCall {
  audience: CodeAudience;
  userId: string;
  plan: "PRO" | "ULTRA";
  idempotencyKey: string;
  nonce: string;
  rawBody: string;
  /** The exact bytes that were signed. */
  bodyBytes: Uint8Array;
}

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy));
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** Constant-time compare of two MAC strings. A length mismatch still scans one input. */
export function macEquals(got: string, want: string): boolean {
  const left = new TextEncoder().encode(got);
  const right = new TextEncoder().encode(want);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function canonical(input: CodeSignInput, bodySha256: string): string {
  return [
    input.ts,
    input.method.toUpperCase(),
    input.path,
    input.query,
    input.audience,
    input.actAs,
    input.plan,
    input.idempotencyKey,
    input.nonce,
    bodySha256,
  ].join("\n");
}

export async function signCodeRequest(secret: string, input: CodeSignInput): Promise<{ signature: string; bodySha256: string }> {
  const bodySha256 = await sha256Hex(typeof input.body === "string" ? new TextEncoder().encode(input.body) : input.body);
  return { signature: await hmacHex(secret, canonical(input, bodySha256)), bodySha256 };
}

export function applyCodeHeaders(headers: Headers, input: CodeSignInput, signed: { signature: string; bodySha256: string }): void {
  headers.set("x-push-internal-ts", input.ts);
  headers.set("x-push-code-sig", signed.signature);
  headers.set("x-push-body-sha256", signed.bodySha256);
  headers.set("x-push-act-as", input.actAs);
  headers.set("x-push-plan", input.plan);
  headers.set("x-push-code-audience", input.audience);
  if (input.idempotencyKey) {headers.set("idempotency-key", input.idempotencyKey);}
  if (input.nonce) {headers.set("x-code-nonce", input.nonce);}
}

export async function verifyCodeRequest(request: Request, secret: string, nowMs: number): Promise<VerifiedCodeCall | Response> {
  const rid = request.headers.get("x-request-id") || "";
  const fail = (status: number, code: string, message: string, details: unknown = null): Response =>
    errorResponse(status, code, message, rid || "req_code", details);
  if (!secret) {return fail(500, "NOT_CONFIGURED", "code hmac secret is not configured");}
  const ts = request.headers.get("x-push-internal-ts") || "";
  if (!/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > CODE_SIG_WINDOW_MS / 1000) {
    return fail(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const audience = request.headers.get("x-push-code-audience") || "";
  if (audience !== "user" && audience !== "internal") {return fail(401, "UNAUTHENTICATED", "unauthenticated");}
  const actAs = request.headers.get("x-push-act-as") || "";
  const userId = parseUuid(actAs);
  if (!userId) {return fail(401, "UNAUTHENTICATED", "unauthenticated");}
  const planHeader = (request.headers.get("x-push-plan") || "").trim().toUpperCase();
  const got = (request.headers.get("x-push-code-sig") || "").toLowerCase();
  const claimed = (request.headers.get("x-push-body-sha256") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got) || !/^[0-9a-f]{64}$/.test(claimed)) {
    return fail(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const url = new URL(request.url);
  const limit = maxBodyBytes(url.pathname);
  const length = request.headers.get("content-length");
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
      return fail(413, "PAYLOAD_TOO_LARGE", "request body too large");
    }
  }
  const bodyBytes = request.method === "GET" || request.method === "HEAD" ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
  if (bodyBytes.byteLength > limit) {
    return fail(413, "PAYLOAD_TOO_LARGE", "request body too large");
  }
  const input: CodeSignInput = {
    ts,
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    audience,
    actAs: userId,
    plan: planHeader,
    idempotencyKey: request.headers.get("idempotency-key") || "",
    nonce: request.headers.get("x-code-nonce") || "",
    body: bodyBytes,
  };
  const signed = await signCodeRequest(secret, input);
  if (!macEquals(claimed, signed.bodySha256) || !macEquals(got, signed.signature)) {
    return fail(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const plan = codePlan(planHeader);
  if (!plan) {
    return fail(403, "CODE_PLAN_REQUIRED", "code sessions require the PRO plan", { requiredPlan: "PRO" });
  }
  const rawBody = url.pathname === CODE_ATTACHMENTS_PATH ? "" : new TextDecoder().decode(bodyBytes);
  return { audience, userId, plan, idempotencyKey: input.idempotencyKey, nonce: input.nonce, rawBody, bodyBytes };
}

export function readJson(raw: string): JsonObject {
  if (!raw.trim()) {return {};}
  let value: unknown;
  try {
    value = JSON.parse(storableJson(raw));
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid json");
  }
  if (!isJsonObject(value)) {throw new HttpError(400, "VALIDATION_ERROR", "json object required");}
  return value;
}
