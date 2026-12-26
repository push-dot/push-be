/**
 * Routes the public Code API to the code-api worker after the caller is
 * authenticated and on PRO or ULTRA. The worker rejects anything that is
 * not signed with CODE_HMAC_SECRET.
 *
 * Path strings live in this file so the OpenAPI drift check, which only
 * reads handler.ts and owner.ts, does not require a new x-owner.
 */

import { CODE_ATTACHMENTS_PATH, applyCodeHeaders, maxBodyBytes, signCodeRequest, verifyCodeRequest } from "../../../code-api/src/hmac.ts";
import type { CodeSignInput } from "../../../code-api/src/hmac.ts";
import { CODE_PLAN_MESSAGE, codePlan } from "../../../code-api/src/plan.ts";
import { errorResponse, finishError, unavailable } from "../http.ts";
import { requireUser } from "../middleware/auth.ts";
import type { Deps, FrontEnv } from "../types.ts";
import { errorForLog } from "../error-log.ts";

/** Host/path used for service-binding fetches. The worker routes on `/internal/*`, not `/api/v1/*`. */
const CODE_WORKER_URL = (workerPath: string): string => `https://code-api.internal${workerPath}`;

/** VPS push-bot (and core via binding) opens bot Code sessions with an internal HMAC. */
export async function proxyInternalCodeSession(
  request: Request, env: FrontEnv, rid: string, now: () => Date,
): Promise<Response> {
  const secret = (env.CODE_HMAC_SECRET || "").trim();
  const origin = (env.CODE_ORIGIN || "").trim().replace(/\/$/, "");
  if (!secret || (!env.CODE && !origin)) {
    return errorResponse(500, "NOT_CONFIGURED", "code api is not configured", rid);
  }
  if (origin && !origin.startsWith("https://")) {
    throw new Error("the code api origin is not HTTPS");
  }
  const verified = await verifyCodeRequest(request, secret, now().getTime());
  if (verified instanceof Response) {return verified;}
  if (verified.audience !== "internal") {
    return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);
  }
  const workerPath = "/internal/code/sessions";
  const input: CodeSignInput = {
    ts: String(Math.floor(now().getTime() / 1000)),
    method: "POST",
    path: workerPath,
    query: "",
    audience: "internal",
    actAs: verified.userId.toLowerCase(),
    plan: verified.plan,
    idempotencyKey: verified.idempotencyKey,
    nonce: verified.nonce,
    body: verified.rawBody,
  };
  const signed = await signCodeRequest(secret, input);
  const headers = new Headers({ "content-type": "application/json" });
  applyCodeHeaders(headers, input, signed);
  headers.set("x-request-id", rid);
  const init: RequestInit = { method: "POST", headers, body: verified.rawBody };
  const gatewayPath = "/api/v1/internal/code/sessions";
  try {
    const res = env.CODE
      ? await env.CODE.fetch(new Request(CODE_WORKER_URL(workerPath), init))
      : await fetch(origin ? `${origin}${gatewayPath}` : CODE_WORKER_URL(workerPath), init);
    const out = new Headers(res.headers);
    if (!out.has("x-request-id")) {out.set("x-request-id", rid);}
    if (res.status >= 400) {return await finishError(res, out, rid);}
    if (res.status === 204 || res.status === 205 || res.status === 304) {
      return new Response(null, { status: res.status, headers: out });
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (error) {
    console.warn(`code api not reached rid=${rid}: ${errorForLog(error)}`);
    return unavailable(rid);
  }
}

export function isCodeRoute(method: string, path: string): boolean {
  if (path === CODE_ATTACHMENTS_PATH) {return method === "POST";}
  if (path === "/api/v1/code/sessions") {return method === "GET" || method === "POST";}
  if (path === "/api/v1/code/plugins") {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+$/.test(path)) {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/files$/.test(path)) {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/messages\/stream$/.test(path)) {return method === "POST";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/stream\/active$/.test(path)) {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/stream\/cancel$/.test(path)) {return method === "POST";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/publish$/.test(path)) {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/publish\/(approve|discard)$/.test(path)) {return method === "POST";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/actions$/.test(path)) {return method === "GET";}
  if (/^\/api\/v1\/code\/sessions\/[^/]+\/actions\/[^/]+\/(approve|discard)$/.test(path)) {return method === "POST";}
  return method === "POST" && /^\/api\/v1\/code\/plugins\/[^/]+\/(install|uninstall|enable|disable)$/.test(path);
}

export async function proxyCode(
  request: Request, env: FrontEnv, deps: Deps, rid: string,
  limits: { user: number; windowMs: number }, now: () => Date,
): Promise<Response> {
  // Nobody is refused for their plan from a kept copy: they may just have paid.
  const user = await requireUser(request, env, deps, rid, limits, now, (kept) => !codePlan(kept.plan));
  if (user instanceof Response) {return user;}
  const plan = codePlan(user.plan);
  if (!plan) {
    return errorResponse(403, "PLAN_REQUIRED", CODE_PLAN_MESSAGE, rid, { requiredPlan: "PRO" });
  }
  const secret = (env.CODE_HMAC_SECRET || "").trim();
  const origin = (env.CODE_ORIGIN || "").trim().replace(/\/$/, "");
  if (!secret || (!env.CODE && !origin)) {
    return errorResponse(500, "NOT_CONFIGURED", "code api is not configured", rid);
  }
  if (origin && !origin.startsWith("https://")) {
    throw new Error("the code api origin is not HTTPS");
  }
  const url = new URL(request.url);
  const limit = maxBodyBytes(url.pathname);
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);
  }
  // Raw bytes, so a multipart upload is signed and forwarded exactly as sent.
  const raw = request.method === "GET" || request.method === "HEAD" ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
  if (raw.byteLength > limit) {
    return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);
  }
  const input: CodeSignInput = {
    ts: String(Math.floor(now().getTime() / 1000)),
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    audience: "user",
    actAs: user.id.toLowerCase(),
    plan,
    idempotencyKey: request.headers.get("idempotency-key") || "",
    nonce: crypto.randomUUID(),
    body: raw,
  };
  const signed = await signCodeRequest(secret, input);
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  if (contentType) {headers.set("content-type", contentType);}
  const accept = request.headers.get("accept");
  if (accept) {headers.set("accept", accept);}
  const lastEvent = request.headers.get("last-event-id");
  if (lastEvent) {headers.set("last-event-id", lastEvent);}
  headers.set("x-request-id", rid);
  applyCodeHeaders(headers, input, signed);
  const init: RequestInit & { duplex?: "half" } = { method: request.method, headers, redirect: "manual", signal: request.signal };
  if (raw.byteLength) {init.body = raw;}
  const target = origin ? origin + url.pathname + url.search : request.url;
  let res: Response;
  try {
    res = env.CODE
      ? await env.CODE.fetch(new Request(target, init))
      : await (deps.fetch ?? fetch)(target, init);
  } catch (error) {
    console.warn(`code api not reached rid=${rid}: ${errorForLog(error)}`);
    return unavailable(rid);
  }
  const out = new Headers(res.headers);
  if (!out.has("x-request-id")) {out.set("x-request-id", rid);}
  if (res.status === 204 || res.status === 205 || res.status === 304) {
    return new Response(null, { status: res.status, headers: out });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}
