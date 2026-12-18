/** HMAC for calls into this Worker (core-api and the AI worker).
 *
 * Canonical string, newline-joined: ts, METHOD, path, query, userId, bodySha256.
 * A missing, stale or wrong signature is rejected before the request reaches a session.
 */

import { timingSafeEqual } from "node:crypto";

const enc = new TextEncoder();

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export const BROWSER_SIG_WINDOW_MS = 60_000;

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy));
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

/** Constant-time compare of two MAC strings. A length mismatch still scans one input. */
export function macEquals(got: string, want: string): boolean {
  const left = enc.encode(got);
  const right = enc.encode(want);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

export function canonical(input: {
  ts: string;
  method: string;
  path: string;
  query: string;
  userId: string;
  bodySha256: string;
}): string {
  return [
    input.ts,
    input.method.toUpperCase(),
    input.path,
    input.query,
    input.userId,
    input.bodySha256,
  ].join("\n");
}

export async function signBrowserRequest(
  secret: string,
  input: { ts: string; method: string; path: string; query: string; userId: string; body: string | Uint8Array },
): Promise<{ signature: string; bodySha256: string }> {
  const bodySha256 = await sha256Hex(
    typeof input.body === "string" ? enc.encode(input.body) : input.body,
  );
  return { signature: await hmacHex(secret, canonical({ ...input, bodySha256 })), bodySha256 };
}

export type VerifiedBrowserCall = { userId: string; rawBody: string };

const fail = (status: number, code: string): Response =>
  Response.json({ error: { code, message: "unauthenticated" } }, { status });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function verifyBrowserRequest(
  request: Request,
  secret: string,
  nowMs: number,
): Promise<VerifiedBrowserCall | Response> {
  if (!secret) {return fail(500, "NOT_CONFIGURED");}
  const ts = request.headers.get("x-push-browser-ts") || "";
  if (!/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > BROWSER_SIG_WINDOW_MS / 1000) {
    return fail(401, "UNAUTHENTICATED");
  }
  const userId = (request.headers.get("x-push-browser-user") || "").toLowerCase();
  if (!UUID.test(userId)) {return fail(401, "UNAUTHENTICATED");}
  const got = (request.headers.get("x-push-browser-sig") || "").toLowerCase();
  const claimed = (request.headers.get("x-push-browser-body-sha256") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got) || !/^[0-9a-f]{64}$/.test(claimed)) {
    return fail(401, "UNAUTHENTICATED");
  }
  const url = new URL(request.url);
  const bodyBytes = request.method === "GET" || request.method === "HEAD"
    ? new Uint8Array()
    : new Uint8Array(await request.clone().arrayBuffer());
  const signed = await signBrowserRequest(secret, {
    ts,
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    userId,
    body: bodyBytes,
  });
  if (!macEquals(claimed, signed.bodySha256) || !macEquals(got, signed.signature)) {
    return fail(401, "UNAUTHENTICATED");
  }
  return { userId, rawBody: new TextDecoder().decode(bodyBytes) };
}