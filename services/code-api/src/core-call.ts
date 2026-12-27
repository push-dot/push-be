/**
 * One signed call to core-api as a session user. Signed with the same HMAC the AI worker's CoreClient uses
 * (gateway signInternal / core_client.sign_core_request); core-api then applies that user's permissions.
 */

import { HttpError, isJsonObject } from "./http.ts";
import type { Json } from "./http.ts";
import type { ToolEnv } from "./session-values.ts";

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy));
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** Must match services/gateway/src/routes/proxy.ts signInternal and services/ai core_client.sign_core_request. */
export async function signCoreRequest(
  secret: string, ts: string, method: string, path: string, query: string,
  actAs: string, company: string, approval: string, idempotencyKey: string, body: Uint8Array,
): Promise<{ signature: string; bodySha256: string }> {
  const bodySha256 = await sha256Hex(body);
  const message = [ts, method.toUpperCase(), path, query, actAs, company, approval, idempotencyKey, bodySha256].join("\n");
  return { signature: await hmacHex(secret, message), bodySha256 };
}

export interface CoreCall {
  method: string;
  path: string;
  query: string;
  body: Uint8Array;
  idempotencyKey: string;
}

export interface CoreCaller {
  secret: string;
  /** Gateway origin. When set, the call is HMAC-signed and the raw secret is not sent. */
  origin?: string;
  /** Private core binding. The shared secret is sent as x-push-internal-secret, which core-api checks. */
  binding?: { fetch(input: Request): Promise<Response> };
  fetchImpl?: typeof fetch;
  nowMs: number;
  userId: string;
}

/** Longer than the longest wait of a core call behind it (a PDF check, 40 s), so core's own error arrives. Tests lower it. */
export const CORE = { limitMs: 60_000 };

/** Signs one core-api call as `caller.userId` and returns `data` of the answer. A non-2xx answer throws its error code. */
export async function sendCore(caller: CoreCaller, call: CoreCall): Promise<Json> {
  const secret = caller.secret.trim();
  const origin = (caller.origin || "").trim().replace(/\/$/, "");
  const ts = String(Math.floor(caller.nowMs / 1000));
  const signed = await signCoreRequest(
    secret, ts, call.method, call.path, call.query, caller.userId, "", "", call.idempotencyKey, call.body,
  );
  const headers = new Headers();
  headers.set("x-push-act-as", caller.userId);
  headers.set("x-push-internal-ts", ts);
  headers.set("x-push-body-sha256", signed.bodySha256);
  headers.set("x-push-internal-sig", signed.signature);
  if (call.body.byteLength) {headers.set("content-type", "application/json");}
  if (call.idempotencyKey) {headers.set("idempotency-key", call.idempotencyKey);}
  // The public gateway verifies the HMAC and adds the secret itself. A private binding skips that, so the secret goes with the call.
  if (!origin && caller.binding) {headers.set("x-push-internal-secret", secret);}
  const url = `${origin || "https://core.internal"}${call.path}${call.query ? `?${call.query}` : ""}`;
  const init: RequestInit & { duplex?: "half" } = { method: call.method, headers };
  if (call.body.byteLength) {init.body = new TextDecoder().decode(call.body);}
  init.signal = AbortSignal.timeout(CORE.limitMs);
  let response: Response;
  let text: string;
  try {
    response = caller.binding && !origin
      ? await caller.binding.fetch(new Request(url, init))
      : await (caller.fetchImpl ?? fetch)(url, init);
    text = await response.text();
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "Push did not answer");
  }
  if (response.status === 204) {return {};}
  // Not JSON: an error answer still carries its status.
  const payload: unknown = await new Response(text).json().catch(() => null);
  if (!response.ok) {
    const err = isJsonObject(payload) && isJsonObject(payload.error) ? payload.error : null;
    const code = err && typeof err.code === "string" ? err.code : "TOOL_FAILED";
    const message = err && typeof err.message === "string" ? err.message : "tool call failed";
    throw new HttpError(response.status, code, message, err?.details ?? null);
  }
  if (isJsonObject(payload) && "data" in payload) {return payload.data;}
  if (payload === null || isJsonObject(payload)) {return payload ?? {};}
  return {};
}

/** The `@` file search: core reads the repository with the user's GitHub connection. */
export async function searchRepoFiles(tools: ToolEnv, userId: string, repo: string, query: string): Promise<Json> {
  const secret = tools.secret.trim();
  const origin = tools.origin.trim();
  if (!secret || (!origin && !tools.binding)) {throw new HttpError(503, "NOT_CONFIGURED", "code files are not configured");}
  // The signed call leaves over the public origin, so only https.
  if (origin && !origin.startsWith("https://")) {throw new HttpError(500, "INTERNAL", "internal error");}
  const search = new URLSearchParams(query ? { repo, query } : { repo });
  return sendCore(
    { ...tools, nowMs: tools.nowMs(), userId },
    { method: "GET", path: "/api/v1/integrations/github/repo-files", query: search.toString(), body: new Uint8Array(), idempotencyKey: "" },
  );
}
