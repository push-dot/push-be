/**
 * Push App tools are the personal harness tools that are already a core-api
 * call (services/ai/src/app/harness/personal/tools.py `_core`, plus
 * list_bookmarks which calls core the same way).
 *
 * The Python handlers are LangGraph tools bound to the AI process. Importing
 * them into this worker would couple Code to the bot. The handlers that
 * matter here are the core-api routes. This adapter signs the same HMAC the
 * AI worker's CoreClient signs (gateway signInternal / core_client.sign_core_request)
 * and calls CORE_ORIGIN as the session user. core-api then applies that user's
 * permissions, including approval cards for accept_offer.
 *
 * Tools that are not HTTP (fit score, document edit, memories, page reads)
 * stay in the Python harness. They need the model and the bot database.
 */

import { HttpError, fieldError, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";

export type ToolTier = "READ" | "SAFE_WRITE" | "RISKY_WRITE";

export interface PushAppTool {
  name: string;
  description: string;
  tier: ToolTier;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Path template. `{name}` is replaced with a UUID argument. */
  path: string;
  /** Argument names sent as a query string instead of a JSON body. */
  query?: ReadonlyArray<string>;
  /** Query values this tool always sends, e.g. the box a list route requires. */
  fixedQuery?: Readonly<Record<string, string>>;
  pathParams?: ReadonlyArray<string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PUSH_APP_TOOLS: ReadonlyArray<PushAppTool> = [
  { name: "search_postings", description: "공고를 찾아요", tier: "READ", method: "GET", path: "/api/v1/postings", query: ["q"] },
  { name: "get_posting", description: "공고 내용을 봐요", tier: "READ", method: "GET", path: "/api/v1/postings/{posting_id}", pathParams: ["posting_id"] },
  { name: "list_bookmarks", description: "저장한 공고를 봐요", tier: "READ", method: "GET", path: "/api/v1/me/bookmarks" },
  { name: "list_offers", description: "받은 제안을 봐요", tier: "READ", method: "GET", path: "/api/v1/me/offers", fixedQuery: { box: "received" } },
  { name: "get_offer", description: "제안 내용을 봐요", tier: "READ", method: "GET", path: "/api/v1/me/offers/{offer_id}", pathParams: ["offer_id"] },
  { name: "list_calendar_events", description: "일정을 봐요", tier: "READ", method: "GET", path: "/api/v1/calendar/events", query: ["from", "to"], fixedQuery: { imported: "false" } },
  { name: "get_my_profile", description: "내 프로필을 봐요", tier: "READ", method: "GET", path: "/api/v1/me/profile" },
  { name: "search_profiles", description: "허브 프로필을 찾아요", tier: "READ", method: "GET", path: "/api/v1/profiles", query: ["q"] },
  { name: "list_posts", description: "글을 봐요", tier: "READ", method: "GET", path: "/api/v1/posts" },
  { name: "list_repo_files", description: "저장소 파일을 찾아요", tier: "READ", method: "GET", path: "/api/v1/integrations/github/repo-files", query: ["repo", "query"] },
  { name: "bookmark_posting", description: "공고를 저장해요", tier: "SAFE_WRITE", method: "POST", path: "/api/v1/postings/{posting_id}/bookmark", pathParams: ["posting_id"] },
  { name: "unbookmark_posting", description: "저장한 공고에서 빼요", tier: "SAFE_WRITE", method: "DELETE", path: "/api/v1/postings/{posting_id}/bookmark", pathParams: ["posting_id"] },
  { name: "create_calendar_event", description: "일정을 추가해요", tier: "SAFE_WRITE", method: "POST", path: "/api/v1/calendar/events" },
  { name: "update_calendar_event", description: "일정을 수정해요", tier: "SAFE_WRITE", method: "PATCH", path: "/api/v1/calendar/events/{event_id}", pathParams: ["event_id"] },
  { name: "delete_calendar_event", description: "일정을 삭제해요", tier: "RISKY_WRITE", method: "DELETE", path: "/api/v1/calendar/events/{event_id}", pathParams: ["event_id"] },
  { name: "accept_offer", description: "제안을 수락해요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/me/offers/{offer_id}/accept", pathParams: ["offer_id"] },
  { name: "decline_offer", description: "제안을 거절해요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/me/offers/{offer_id}/decline", pathParams: ["offer_id"] },
  { name: "send_offer_message", description: "제안에 답장을 보내요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/me/offers/{offer_id}/messages", pathParams: ["offer_id"] },
  { name: "send_offer", description: "커피챗 제안을 보내요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/profiles/{profile_id}/offer", pathParams: ["profile_id"] },
  { name: "create_post", description: "글을 올려요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/posts" },
  { name: "create_comment", description: "댓글을 남겨요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/posts/{post_id}/comments", pathParams: ["post_id"] },
  { name: "follow_user", description: "이 사람을 팔로우해요", tier: "RISKY_WRITE", method: "POST", path: "/api/v1/users/{user_id}/follow", pathParams: ["user_id"] },
  { name: "update_my_profile", description: "내 프로필을 수정해요", tier: "RISKY_WRITE", method: "PATCH", path: "/api/v1/me/profile" },
];

const BY_NAME = new Map(PUSH_APP_TOOLS.map((tool) => [tool.name, tool]));

export function pushAppTool(name: string): PushAppTool | null {
  return BY_NAME.get(name) ?? null;
}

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

export interface ToolCallContext {
  /** Approval card id. Required for SAFE_WRITE and RISKY_WRITE. Sent as x-push-approval; core consumes the card single-use. */
  approvalId?: string;
  /** Employer company id. Sent as x-push-company when set. */
  companyId?: string;
  /** Stable across retries of the same write. A new UUID is not used. */
  idempotencyKey?: string;
}

export interface CoreCall {
  method: string;
  path: string;
  query: string;
  body: Uint8Array;
  idempotencyKey: string;
}

/** Builds the core-api request for one catalogued tool. Refuses anything that is not in the catalog. */
export function buildCoreCall(toolName: string, args: JsonObject, idempotencyKey: string): CoreCall {
  const tool = pushAppTool(toolName);
  if (!tool) {throw new HttpError(404, "NOT_FOUND", "unknown tool");}
  const pathParams = new Set(tool.pathParams ?? []);
  const queryParams = new Set(tool.query ?? []);
  let path = tool.path;
  for (const name of pathParams) {
    const value = args[name];
    if (typeof value !== "string" || !UUID.test(value)) {throw fieldError(name, "must be a UUID");}
    path = path.replace(`{${name}}`, value.toLowerCase());
  }
  if (path.includes("{") || path.includes("..")) {throw new HttpError(400, "VALIDATION_ERROR", "invalid core path");}
  const query = new URLSearchParams();
  for (const name of queryParams) {
    const value = args[name];
    if (value === undefined || value === null || value === "") {continue;}
    if (typeof value !== "string") {throw fieldError(name, "must be a string");}
    query.set(name, value);
  }
  for (const [name, value] of Object.entries(tool.fixedQuery ?? {})) {
    query.set(name, value);
  }
  const bodyArgs: JsonObject = {};
  for (const [key, value] of Object.entries(args)) {
    if (pathParams.has(key) || queryParams.has(key)) {continue;}
    bodyArgs[key] = value;
  }
  const write = tool.method !== "GET";
  const body = write ? new TextEncoder().encode(JSON.stringify(bodyArgs)) : new Uint8Array();
  return { method: tool.method, path, query: query.toString(), body, idempotencyKey: write ? idempotencyKey : "" };
}

export interface PushAppCaller {
  secret: string;
  /** Gateway origin. When set, the call is HMAC-signed and the raw secret is not sent. */
  origin?: string;
  /** Private core binding. The shared secret is sent as x-push-internal-secret, which core-api checks. */
  binding?: { fetch(input: Request): Promise<Response> };
  fetchImpl?: typeof fetch;
  nowMs: number;
  userId: string;
}

function stableJson(value: Json): string {
  if (value === null || typeof value !== "object") {return JSON.stringify(value);}
  if (Array.isArray(value)) {return `[${value.map((item) => stableJson(item)).join(",")}]`;}
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`).join(",")}}`;
}

async function stableToolKey(userId: string, toolName: string, args: JsonObject, approval: string, company: string): Promise<string> {
  const message = [userId, toolName, stableJson(args), approval, company].join("\n");
  return sha256Hex(new TextEncoder().encode(message));
}

export async function callPushAppTool(caller: PushAppCaller, toolName: string, args: JsonObject, context: ToolCallContext = {}): Promise<Json> {
  const tool = pushAppTool(toolName);
  if (!tool) {throw new HttpError(404, "NOT_FOUND", "unknown tool");}
  const secret = caller.secret.trim();
  const origin = (caller.origin || "").trim().replace(/\/$/, "");
  if (!secret || (!origin && !caller.binding)) {
    throw new HttpError(503, "NOT_CONFIGURED", "push app tools are not configured");
  }
  if (origin && !origin.startsWith("https://")) {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
  const company = (context.companyId ?? "").trim();
  if (company && !UUID.test(company)) {throw fieldError("companyId", "must be a UUID");}
  const approval = (context.approvalId ?? "").trim();
  if (tool.tier !== "READ") {
    if (!UUID.test(approval)) {throw new HttpError(403, "APPROVAL_REQUIRED", "this tool needs approval");}
  }
  const provided = (context.idempotencyKey ?? "").trim();
  if (provided.length > 200) {throw fieldError("idempotencyKey", "must be at most 200 characters");}
  const idempotencyKey = tool.method === "GET"
    ? ""
    : provided || await stableToolKey(caller.userId, toolName, args, tool.tier === "READ" ? "" : approval, company);
  const call = buildCoreCall(toolName, args, idempotencyKey);
  return sendCore({ ...caller, secret, origin }, call, { company, approval: tool.tier === "READ" ? "" : approval });
}

/** Longer than the longest wait of a core call behind it (a PDF check, 40 s), so core's own error arrives. Tests lower it. */
export const CORE = { limitMs: 60_000 };

/** Signs one core-api call as `caller.userId` and returns `data` of the answer. A non-2xx answer throws its error code. */
export async function sendCore(caller: PushAppCaller, call: CoreCall, extra: { company?: string; approval?: string } = {}): Promise<Json> {
  const secret = caller.secret.trim();
  const origin = (caller.origin || "").trim().replace(/\/$/, "");
  const company = extra.company ?? "";
  const signedApproval = extra.approval ?? "";
  const ts = String(Math.floor(caller.nowMs / 1000));
  const signed = await signCoreRequest(
    secret, ts, call.method, call.path, call.query, caller.userId, company, signedApproval, call.idempotencyKey, call.body,
  );
  const headers = new Headers();
  headers.set("x-push-act-as", caller.userId);
  headers.set("x-push-internal-ts", ts);
  headers.set("x-push-body-sha256", signed.bodySha256);
  headers.set("x-push-internal-sig", signed.signature);
  if (company) {headers.set("x-push-company", company);}
  if (signedApproval) {headers.set("x-push-approval", signedApproval);}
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
