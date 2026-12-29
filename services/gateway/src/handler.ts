/**
 * Gateway request pipeline.
 *
 * index.ts is the Worker entry. This module dispatches the routes the
 * gateway answers itself and forwards AI routes to AI_ORIGIN (push-bot) or AGENT_ORIGIN (push-agent).
 */

import { storableUrl } from "../../../packages/contracts/src/storable.ts";
import type { Deps, FrontEnv } from "./types.ts";
import { errorResponse, fieldError, localizeError, parseUuid, preflight, requestIdOf, requestLang, withCors, fromEntrance } from "./http.ts";
import { maskSensitiveNumbersInBody } from "./middleware/sensitive-numbers.ts";
import { observabilityConfig, reportError } from "./observability.ts";
import { authMe } from "./routes/auth.ts";
import { health, liveness } from "./routes/health.ts";
import { getConversation, listConversations } from "./routes/conversations.ts";
import { aiOriginFor, isBotThread, listMessages } from "./routes/conversation-messages.ts";
import { streamActive, streamBotActive, streamBotCancel, streamCancel, streamMessage } from "./routes/conversation-stream.ts";
import { aiModels, jobSites } from "./routes/catalog.ts";
import { botAccessGate } from "./routes/bot-access.ts";
import { minVersionGate } from "./routes/min-version.ts";
import { ownerOf } from "./routes/owner.ts";
import { isCodeRoute, proxyCode, proxyInternalCodeSession } from "./routes/code.ts";
import { invalidateAfterWrite, isInternalCall, proxy, proxyPython } from "./routes/proxy.ts";

export type { Deps, FrontEnv, Query } from "./types.ts";
export { releaseExpired } from "./middleware/ratelimit-leases.ts";
export { resetLimits } from "./middleware/ratelimit.ts";

const SERVICE = "gateway";

export async function handle(received: Request, env: FrontEnv, deps: Deps): Promise<Response> {
  const request = await fromEntrance(received, env);
  const rid = deps.rid ?? requestIdOf(request);
  let url: URL;
  try {
    url = storableUrl(new URL(request.url));
  } catch {
    return errorResponse(400, "VALIDATION_ERROR", "invalid url", rid);
  }
  const path = url.pathname;
  if (request.method === "OPTIONS") {
    try {
      return withCors(request, env, preflight(request, env));
    } catch (error) {
      reportError(error, observabilityConfig(env, SERVICE), request, rid, { capture: deps.capture, waitUntil: deps.waitUntil });
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  try {
    const response = await route(request, env, deps, url, path, rid);
    return withCors(request, env, await localizeError(response, requestLang(request)));
  } catch (error) {
    reportError(error, observabilityConfig(env, SERVICE), request, rid, { capture: deps.capture, waitUntil: deps.waitUntil });
    try {
      return withCors(request, env, await localizeError(errorResponse(500, "INTERNAL", "internal error", rid), requestLang(request)));
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
}

async function route(received: Request, env: FrontEnv, deps: Deps, url: URL, path: string, rid: string): Promise<Response> {
  const request = await maskSensitiveNumbersInBody(received, path,
    async () => await isInternalCall(received, env, rid) !== false);
  const now = deps.now ?? (() => new Date());
  const limits = deps.limits ?? { user: 600, public: 60, windowMs: 60_000 };
  if ((request.method === "GET" || request.method === "HEAD")
    && (path === "/health" || path === "/api/v1/health")) {
    return liveness(request, env, rid);
  }
  if (request.method === "GET" && (path === "/healthz" || path === "/api/v1/healthz")) {
    return health(request, deps, path, rid, limits, now);
  }
  if (request.method === "GET" && path === "/api/v1/auth/me") {
    return authMe(request, env, deps, rid, limits, now);
  }
  // A bot's thread is stored as a conversation and is not one to any client. Every route under
  // /conversations/{id}, in this worker, core and the AI service, is reached through here, so the
  // rule sits here once. An id this parser cannot read goes no further: the AI service reads other
  // spellings of one id, such as {…} and urn:uuid:…, and the probe below would not see them.
  const named = path.match(/^\/api\/v1\/conversations\/([^/]+)/);
  let conversationId: string | null = null;
  if (named && named[1] !== "shared") {
    conversationId = parseUuid(named[1]);
    if (!conversationId) {return fieldError("id", "must be a UUID", rid);}
    if (await isBotThread(deps, conversationId)) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
  }
  const upgrade = minVersionGate(request, env, path, rid);
  if (upgrade) {return upgrade;}
  const gated = await botAccessGate(request, env, deps, path, rid, limits, now);
  if (gated) {return gated;}
  if (request.method === "GET" && path === "/api/v1/conversations") {
    return listConversations(request, env, deps, url, rid, limits, now);
  }
  const one = path.match(/^\/api\/v1\/conversations\/([^/]+)$/);
  if (request.method === "GET" && one) {
    return getConversation(request, env, deps, one[1], rid, limits, now);
  }
  const messages = path.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
  if (request.method === "GET" && messages) {
    return listMessages(request, env, deps, url, messages[1], rid, limits, now);
  }
  const active = path.match(/^\/api\/v1\/conversations\/([^/]+)\/messages\/stream\/active$/);
  if (request.method === "GET" && active) {
    return streamActive(request, env, deps, url, active[1], rid, limits, now);
  }
  const conversationStream = path.match(/^\/api\/v1\/conversations\/([^/]+)\/messages\/stream$/);
  if (request.method === "POST" && conversationStream) {
    return streamMessage(request, env, deps, rid, false, conversationStream[1]);
  }
  const cancel = path.match(/^\/api\/v1\/conversations\/([^/]+)\/stream\/cancel$/);
  if (request.method === "POST" && cancel) {
    return streamCancel(request, env, deps, cancel[1], rid, limits, now);
  }
  if (request.method === "POST" && /^\/api\/v1\/bots\/[^/]+\/messages\/stream$/.test(path)) {
    return streamMessage(request, env, deps, rid, true);
  }
  const botStream = path.match(/^\/api\/v1\/bots\/([^/]+)\/stream$/);
  if (request.method === "GET" && botStream) {
    return streamBotActive(request, env, deps, url, botStream[1], rid, limits, now);
  }
  const botCancel = path.match(/^\/api\/v1\/bots\/([^/]+)\/stream\/cancel$/);
  if (request.method === "POST" && botCancel) {
    return streamBotCancel(request, env, deps, botCancel[1], rid, limits, now);
  }
  if (request.method === "GET" && path === "/api/v1/ai/models") {
    return aiModels(request, env, deps, url, rid, limits, now);
  }
  if (request.method === "GET" && path === "/api/v1/integrations/job-sites") {
    return jobSites(request, env, deps, rid, limits, now);
  }
  if (request.method === "POST" && path === "/api/v1/internal/code/sessions") {
    return proxyInternalCodeSession(request, env, rid, now);
  }
  if (isCodeRoute(request.method, path)) {
    return proxyCode(request, env, deps, rid, limits, now);
  }
  const owner = ownerOf(request.method, path);
  if (owner === "deny") {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
  const internal = owner === "core" && await isInternalCall(request, env, rid);
  if (internal instanceof Response) {return internal;}
  if (path.startsWith("/api/v1/internal/") && !internal) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
  const proxied = owner === "core"
    ? await proxy(request, env.CORE, rid, internal ? (env.INTERNAL_API_SECRET || "").trim() : "")
    : await proxyPython(request, env, deps, rid, await aiOriginFor(env, deps, conversationId));
  if (proxied.status >= 200 && proxied.status < 300) {
    const method = request.method;
    if (method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE") {
      await invalidateAfterWrite(request, path, deps);
    }
  }
  return proxied;
}
