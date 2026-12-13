/**
 * HMAC for every Code Worker request. The gateway signs after it has checked
 * the user token and the plan. core-api signs POST /internal/code/sessions.
 * A request with a missing or wrong signature is rejected.
 *
 * Canonical string, newline-joined:
 * ts, METHOD, path, query, audience, actAs, plan, idempotencyKey, bodySha256.
 */

import { timingSafeEqual } from "node:crypto";

import { HttpError, errorResponse, isJsonObject, parseUuid } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { codePlan } from "./plan.ts";

export const CODE_SIG_WINDOW_MS = 60_000;
export const MAX_BODY_BYTES = 1 << 20;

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
  body: string;
}

export interface VerifiedCodeCall {
  audience: CodeAudience;
  userId: string;
  plan: "PRO" | "ULTRA";
  idempotencyKey: string;
  rawBody: string;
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

const seenSignatures = new Map<string, number>();

/** Test hook. The worker process keeps this map for the signature window. */
export function resetCodeReplayCache(): void {
  seenSignatures.clear();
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

function acceptOnce(signature: string, nowMs: number): boolean {
  const limit = nowMs - CODE_SIG_WINDOW_MS;
  for (const [key, at] of seenSignatures) {
    if (at < limit) {seenSignatures.delete(key);}
  }
  const prior = seenSignatures.get(signature);
  if (prior !== undefined && nowMs - prior <= CODE_SIG_WINDOW_MS) {return false;}
  seenSignatures.set(signature, nowMs);
  return true;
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
    bodySha256,
  ].join("\n");
}

export async function signCodeRequest(secret: string, input: CodeSignInput): Promise<{ signature: string; bodySha256: string }> {
  const bodySha256 = await sha256Hex(new TextEncoder().encode(input.body));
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
  const length = request.headers.get("content-length");
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
      return fail(413, "PAYLOAD_TOO_LARGE", "request body too large");
    }
  }
  const rawBody = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
    return fail(413, "PAYLOAD_TOO_LARGE", "request body too large");
  }
  const url = new URL(request.url);
  const input: CodeSignInput = {
    ts,
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    audience,
    actAs: userId,
    plan: planHeader,
    idempotencyKey: request.headers.get("idempotency-key") || "",
    body: rawBody,
  };
  const signed = await signCodeRequest(secret, input);
  if (!macEquals(claimed, signed.bodySha256) || !macEquals(got, signed.signature)) {
    return fail(401, "UNAUTHENTICATED", "unauthenticated");
  }
  const plan = codePlan(planHeader);
  if (!plan) {
    return fail(403, "PLAN_REQUIRED", "code sessions require the PRO plan", { requiredPlan: "PRO" });
  }
  const idempotentCreate = request.method === "POST"
    && (url.pathname === "/api/v1/code/sessions" || url.pathname === "/internal/code/sessions")
    && input.idempotencyKey.length > 0;
  const mutating = request.method !== "GET" && request.method !== "HEAD";
  if (mutating && !idempotentCreate && !acceptOnce(got, nowMs)) {
    return fail(401, "UNAUTHENTICATED", "unauthenticated");
  }
  return { audience, userId, plan, idempotencyKey: input.idempotencyKey, rawBody };
}

export function readJson(raw: string): JsonObject {
  if (!raw.trim()) {return {};}
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid json");
  }
  if (!isJsonObject(value)) {throw new HttpError(400, "VALIDATION_ERROR", "json object required");}
  return value;
}
