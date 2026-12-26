import type { Deps, FrontEnv } from "../types.ts";
import { errorResponse, finishError, secretEquals, sha256Hex, unavailable } from "../http.ts";
import { isolate } from "../middleware/ratelimit.ts";
import { clearLease } from "../middleware/ratelimit-leases.ts";
import { errorForLog } from "../error-log.ts";

// Largest body a worker accepts: a 20 MiB file (core sources and attachments, python evidence uploads)
// plus the 512 KiB of other form fields core allows (core-api upload-rules.ts FORM_OVERHEAD_BYTES).
export const MAX_BODY_BYTES = (20 << 20) + (512 << 10);
// Act-as headers the AI worker signs. The gateway, not the caller, adds x-push-internal-secret for core.
const ACT_AS = new Set(["x-push-act-as", "x-push-company", "x-push-approval"]);
const SIG_WINDOW_S = 60;

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

const hmacHex = async (secret: string, message: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return hex(mac);
};

/** Must match services/ai/src/app/harness/core_client.py sign_core_request. query has no leading "?". */
export const signInternal = (
  secret: string, ts: string, method: string, path: string, query: string,
  actAs: string, company: string, approval: string, idempotencyKey: string, bodySha256: string,
): Promise<string> =>
  hmacHex(secret, [ts, method.toUpperCase(), path, query, actAs, company, approval, idempotencyKey, bodySha256].join("\n"));

// The AI worker sends small JSON only, so a signed body is read (to check its hash) up to this size.
const MAX_SIGNED_BODY_BYTES = 1 << 20;

// Reads a copy, so the proxy still streams the original. null when the body is over the cap.
const bodySha256 = async (request: Request): Promise<string | null> => {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  const reader = request.clone().body?.getReader();
  for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
    size += next.value.byteLength;
    // Not awaited: a tee branch's cancel settles only once the original is cancelled too.
    if (size > MAX_SIGNED_BODY_BYTES) {void reader?.cancel(); return null;}
    chunks.push(next.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {body.set(chunk, offset); offset += chunk.byteLength;}
  return hex(await crypto.subtle.digest("SHA-256", body));
};

const ipAllowed = (request: Request, env: FrontEnv): boolean => {
  const allowed = (env.INTERNAL_ALLOWED_IPS || "").split(",").map((ip) => ip.trim()).filter(Boolean);
  return !allowed.length || allowed.includes((request.headers.get("cf-connecting-ip") || "").trim());
};

/** True when the AI worker signed this request within the window (and, if set, it came from an allowed IP). A 413 when a signed body is too big to hash. */
export async function isInternalCall(request: Request, env: FrontEnv, rid: string, nowMs = Date.now()): Promise<boolean | Response> {
  const secret = (env.INTERNAL_API_SECRET || "").trim();
  const ts = request.headers.get("x-push-internal-ts") || "";
  if (!secret || !/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > SIG_WINDOW_S) {return false;}
  if (!ipAllowed(request, env)) {return false;}
  const h = request.headers;
  const got = (h.get("x-push-internal-sig") || "").toLowerCase();
  const claimed = (h.get("x-push-body-sha256") || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(got) || !/^[0-9a-f]{64}$/.test(claimed)) {return false;}
  const url = new URL(request.url);
  const want = await signInternal(secret, ts, request.method, url.pathname, url.search.slice(1),
    h.get("x-push-act-as") || "", h.get("x-push-company") || "", h.get("x-push-approval") || "", h.get("idempotency-key") || "", claimed);
  // The HMAC covers headers only, so an unsigned caller never makes the isolate read or buffer the body.
  if (!(await secretEquals(got, want))) {return false;}
  if (request.body) {
    const length = h.get("content-length");
    if (length === null || !/^\d+$/.test(length)) {return false;}
    if (Number(length) > MAX_SIGNED_BODY_BYTES) {return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);}
  }
  const body = await bodySha256(request);
  if (body === null) {return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);}
  return secretEquals(claimed, body);
}

// Inits whose streamed body went over the cap; relay answers those with 413 instead of 500.
const overCap = new WeakSet<RequestInit>();

// content-length is the client's word, and a chunked body has none: count the bytes as they stream through.
function capped(body: ReadableStream<Uint8Array>, init: RequestInit): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen <= MAX_BODY_BYTES) {return controller.enqueue(chunk);}
      overCap.add(init);
      controller.error(new Error("request body too large"));
    },
  }));
}

// Every x-push-* header is the gateway's or a worker's to set. A client copy is dropped.
function forwardInit(request: Request, rid: string, internalSecret: string): (RequestInit & { headers: Headers }) | Response {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) {
    return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);
  }
  const headers = new Headers(request.headers);
  for (const name of Array.from(headers.keys())) {
    if (name.startsWith("x-push-") && !(internalSecret && ACT_AS.has(name))) {headers.delete(name);}
  }
  if (internalSecret) {headers.set("x-push-internal-secret", internalSecret);}
  headers.delete("host");
  headers.set("x-request-id", rid);
  const init: RequestInit & { headers: Headers; duplex?: "half" } = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    // Stream the body through; buffering it let one upload exhaust isolate memory.
    init.body = capped(request.body, init);
    init.duplex = "half";
  }
  return init;
}

async function relay(send: () => Promise<Response>, rid: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await send();
  } catch (error) {
    if (overCap.has(init)) {return errorResponse(413, "PAYLOAD_TOO_LARGE", "request body too large", rid);}
    console.warn(`upstream not reached rid=${rid}: ${errorForLog(error)}`);
    return unavailable(rid);
  }
  const out = new Headers(res.headers);
  if (!out.has("x-request-id")) {out.set("x-request-id", rid);}
  if (res.status >= 400) {return finishError(res, out, rid);}
  if (res.status === 204 || res.status === 205 || res.status === 304) {
    return new Response(null, { status: res.status, headers: out });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}

// internalSecret: set only after isInternalCall passed; core reads it as the worker's act-as credential.
export async function proxy(request: Request, binding: FrontEnv["CORE"] | undefined, rid: string, internalSecret = ""): Promise<Response> {
  if (!binding) {throw new Error("the CORE binding is not configured");}
  const init = forwardInit(request, rid, internalSecret);
  if (init instanceof Response) {return init;}
  return relay(() => binding.fetch(new Request(request.url, init)), rid, init);
}

// The origin is the public VPS, so it must be HTTPS and carry the shared secret. push-bot (AI_ORIGIN) unless the caller names push-agent's.
export async function proxyPython(request: Request, env: FrontEnv, deps: Deps, rid: string, target = env.AI_ORIGIN): Promise<Response> {
  const origin = (target || "").trim().replace(/\/$/, "");
  const secret = (env.AI_SHARED_SECRET || "").trim();
  if (!origin) {return errorResponse(500, "NOT_CONFIGURED", "ai origin is not configured", rid);}
  if (!secret || !origin.startsWith("https://")) {throw new Error("the AI origin is not HTTPS or has no secret");}
  const init = forwardInit(request, rid, "");
  if (init instanceof Response) {return init;}
  const outHeaders = init.headers;
  outHeaders.set("x-push-ai-secret", secret);
  outHeaders.delete("x-forwarded-for");
  const edgeIp = request.headers.get("cf-connecting-ip")?.trim();
  if (edgeIp) {outHeaders.set("cf-connecting-ip", edgeIp);}
  else {outHeaders.delete("cf-connecting-ip");}
  const url = new URL(request.url);
  const fetchImpl = deps.fetch ?? fetch;
  // Concatenate, never resolve: ownerOf already refused `//`, so the host stays the origin's.
  return relay(() => fetchImpl(origin + url.pathname + url.search, init), rid, init);
}
export async function invalidateAfterWrite(request: Request, path: string, deps: Deps): Promise<void> {
  if (path !== "/api/v1/auth/logout" && path !== "/api/v1/auth/refresh") {return;}
  const authz = request.headers.get("authorization") || "";
  if (!authz.startsWith("Bearer ")) {return;}
  const token = authz.slice(7);
  if (!token) {return;}
  try {
    const hash = await sha256Hex(token);
    isolate.dropAuth(hash);
    await clearLease(deps, hash);
  } catch {
    return;
  }
}
