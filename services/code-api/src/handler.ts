/**
 * Public and internal HTTP for the Code worker. The gateway (or core-api,
 * for POST /internal/code/sessions) has already signed the request.
 * Live runs are forwarded to the session host, which is a Durable Object
 * in production and an in-process runtime in tests.
 */

import { ACTION_STATUSES, coreActions, presentAction } from "./actions.ts";
import type { Action } from "./actions.ts";
import { attachmentIds, presentAttachment, storeUpload, usableAttachments } from "./attachments.ts";
import type { BlobBucket } from "./blobs.ts";
import { checkPdf, checkPicture } from "./core-runs.ts";
import { CODE_ATTACHMENTS_PATH, readJson, verifyCodeRequest } from "./hmac.ts";
import type { VerifiedCodeCall } from "./hmac.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError, data, errorOf, errorResponse, fieldError, isJsonObject, parseUuid, requestIdOf } from "./http.ts";
import type { JsonObject } from "./http.ts";
import type { NonceStore } from "./nonce.ts";
import type { KeyState } from "./key-state.ts";
import { keyCompanyOf, keySourceOf, modelFor } from "./models.ts";
import type { KeyCompany, KeySource } from "./models.ts";
import { presentPublish } from "./publish.ts";
import { CODE_MACHINES_OFF_MESSAGE, CODE_OFF_MESSAGE, SESSION_READS, besidePlan, codeOff, codePlan, machinesOff, planRequired } from "./plan.ts";
import { terms14Apply } from "./terms.ts";
import { searchRepoFiles } from "./core-call.ts";
import { disablePlugin, enablePlugin, installPlugin, listPlugins, parseConfig, uninstallPlugin } from "./plugins.ts";
import type { SessionHost } from "./session.ts";
import type { ToolEnv } from "./session-values.ts";
import type { TransferState } from "./transfer.ts";
import type { CodeEnv, Session, SessionStore } from "./types.ts";

export interface CodeDeps {
  store: SessionStore;
  host: SessionHost;
  now: () => Date;
  nowMs: () => number;
  /** Live `users.plan`. When set, a downgrade beats the signed plan header. */
  planOf?: (userId: string) => Promise<string | null>;
  /** The user's agreement to the AI transfer notice now. Every Code model runs at an outside provider. */
  transferOf: (userId: string) => Promise<TransferState>;
  /** The terms version the user agreed to with the age confirmation, null when there is none (terms.ts). */
  termsOf: (userId: string) => Promise<string | null>;
  /** Whether the user saved an API key of this company, and if it still works. */
  keyStateOf: (userId: string, company: KeyCompany) => Promise<KeyState>;
  /** Shared replay store. Required for mutating requests that are not idempotent creates. */
  nonces?: NonceStore;
  /** Signed calls to core-api as the session user. Needed for the files route. */
  tools?: ToolEnv;
  /** R2 bucket for attachment bytes. Needed for uploads. */
  bucket?: BlobBucket;
  /** An attached picture is read before it is kept, from one minute before PICTURE_READER_FROM. */
  readsPictures?: boolean;
}

/** GPT models go to a company that only the current AI transfer notice names. */
async function allowModel(deps: CodeDeps, userId: string, model: string | null): Promise<void> {
  if (!model?.startsWith("openai/")) {return;}
  const { needs } = await deps.transferOf(userId);
  if (needs !== null) {
    throw new HttpError(403, "AI_TRANSFER_UPDATE_REQUIRED", "confirm the current AI transfer notice to use this model", { version: needs });
  }
}

/** A run on the user's own key needs a model of a company they saved a working key of. It never falls back to credits. */
async function allowOwnKey(deps: CodeDeps, userId: string, model: string | null, keySource: KeySource): Promise<void> {
  if (keySource === "CREDITS") {return;}
  const company = keyCompanyOf(model ?? "");
  if (!company) {throw new HttpError(403, "MODEL_NOT_ALLOWED", "this model runs on credits only", { field: "model", reason: "OWN_KEY" });}
  const state = await deps.keyStateOf(userId, company);
  if (state === null) {throw new HttpError(409, "CODE_KEY_REQUIRED", "save an API key for this company first", { company });}
  if (state === "REFUSED") {throw new HttpError(409, "CODE_KEY_REFUSED", "the company refused this API key", { company });}
}

const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

interface SessionBody {
  id: string;
  title: string;
  status: Session["status"];
  outcome: Session["outcome"];
  endedAt: string | null;
  repoFullName: string | null;
  prUrl: string | null;
  conversationId: string | null;
  approvalId: string | null;
  model: string | null;
  keySource: KeySource;
  path: string;
  createdAt: string;
  updatedAt: string;
}

function present(session: Session): SessionBody {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    outcome: session.outcome,
    endedAt: session.endedAt,
    repoFullName: session.repoFullName,
    prUrl: session.prUrl,
    conversationId: session.conversationId,
    approvalId: session.approvalId,
    model: session.model,
    keySource: session.keySource,
    path: `/code/${session.id}`,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

/** A new session and every message: what the user writes goes to a model. */
const TO_MODEL = /^(\/api\/v1|\/internal)\/code\/sessions(\/[^/]+\/messages\/stream)?$/;

/** The POSTs that can end in a machine start: a new session, a message, publishing. */
const STARTS_MACHINE = /^(\/api\/v1|\/internal)\/code\/sessions(\/[^/]+\/(messages\/stream|publish\/approve))?$/;

/** Core ends the running turn of a session with an error of its own: the user deleted the API key it runs on. */
const END_RUN = /^\/internal\/code\/sessions\/([^/]+)\/end$/;

/** Stopping a run stays open to a user terms 1.4 do not apply to. */
const STOPS = /^\/api\/v1\/code\/sessions\/[^/]+\/stream\/cancel$/;

/** Session creates with an Idempotency-Key retry the same session. Everything else is single use. */
function tracksNonce(method: string, path: string, idempotencyKey: string): boolean {
  if (method === "GET" || method === "HEAD") {return false;}
  const idempotentCreate = method === "POST"
    && (path === "/api/v1/code/sessions" || path === "/internal/code/sessions")
    && idempotencyKey.length > 0;
  return !idempotentCreate;
}

function titleOf(value: unknown): string {
  if (value === undefined || value === null || value === "") {return "Code";}
  if (typeof value !== "string") {throw fieldError("title", "must be a string");}
  const title = value.trim();
  if (!title || title.length > 200) {throw fieldError("title", "must be 1-200 characters");}
  return title;
}

function repoOf(value: unknown): string | null {
  if (value === undefined || value === null || value === "") {return null;}
  if (typeof value !== "string") {throw fieldError("repoFullName", "must be owner/name");}
  const parts = value.split("/");
  const owner = parts[0] ?? "";
  const name = parts[1] ?? "";
  if (parts.length !== 2 || !REPO_SEGMENT.test(owner) || !REPO_SEGMENT.test(name)) {
    throw fieldError("repoFullName", "must be owner/name");
  }
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw fieldError("repoFullName", "must be owner/name");
  }
  return value;
}

function textOf(body: JsonObject): string {
  const raw = body.text ?? body.prompt;
  return typeof raw === "string" ? raw : "";
}

function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") {return null;}
  if (typeof value !== "string") {throw fieldError(field, "must be a UUID");}
  const id = parseUuid(value);
  if (!id) {throw fieldError(field, "must be a UUID");}
  return id;
}

async function forward(host: SessionHost, sessionId: string, userId: string, path: string, method: string, body?: string, lastEventId?: string, signal?: AbortSignal): Promise<Response> {
  const headers = new Headers({ "x-push-act-as": userId, "x-code-session": sessionId });
  if (lastEventId) {headers.set("last-event-id", lastEventId);}
  if (body !== undefined) {headers.set("content-type", "application/json");}
  return host.fetch(new Request(`https://code-session${path}`, { method, headers, body, signal }));
}

export async function handle(request: Request, env: CodeEnv, deps: CodeDeps): Promise<Response> {
  const rid = requestIdOf(request);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return errorResponse(400, "VALIDATION_ERROR", "invalid url", rid);
  }
  const path = url.pathname;
  if (request.method === "GET" && (path === "/healthz" || path === "/api/v1/healthz")) {
    return data(200, { status: "ok" }, rid);
  }
  try {
    const secret = (env.CODE_HMAC_SECRET || "").trim();
    let verified = await verifyCodeRequest(request, secret, deps.nowMs());
    if (verified instanceof Response) {return verified;}
    const changes = request.method !== "GET";
    const notTheirs = changes && !STOPS.test(path) && !END_RUN.test(path)
      && !terms14Apply(await deps.termsOf(verified.userId), env, deps.now());
    if ((changes && codeOff(env)) || notTheirs) {return errorResponse(403, "CODE_UNAVAILABLE", CODE_OFF_MESSAGE, rid);}
    // Before the nonce, any row and any reservation.
    if (request.method === "POST" && STARTS_MACHINE.test(path) && machinesOff(env, deps.nowMs())) {
      return errorResponse(403, "CODE_MACHINES_OFF", CODE_MACHINES_OFF_MESSAGE, rid);
    }
    if (tracksNonce(request.method, path, verified.idempotencyKey)) {
      if (!parseUuid(verified.nonce)) {
        return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);
      }
      if (!deps.nonces) {
        return errorResponse(500, "NOT_CONFIGURED", "code replay store is not configured", rid);
      }
      if (await deps.nonces.claim(verified.nonce, deps.nowMs()) === "replay") {
        return errorResponse(409, "REPLAYED", "request was already used", rid);
      }
    }
    if (deps.planOf && request.method === "GET" && verified.audience === "user" && SESSION_READS.test(path)) {
      return await besidePlan(deps.planOf(verified.userId), route(request, url, path, verified, deps, rid), rid);
    }
    if (deps.planOf) {
      const live = codePlan(await deps.planOf(verified.userId));
      if (!live) {
        return planRequired(rid);
      }
      verified = { ...verified, plan: live };
    }
    const internal = path === "/internal/code/sessions" || END_RUN.test(path);
    if (internal && verified.audience !== "internal") {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
    if (!internal && verified.audience !== "user") {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
    if (request.method === "POST" && TO_MODEL.test(path) && !(await deps.transferOf(verified.userId)).agreed) {
      return errorResponse(403, "CONSENT_REQUIRED", "AI overseas transfer acknowledgment is required", rid);
    }
    return await route(request, url, path, verified, deps, rid);
  } catch (error) {
    if (error instanceof HttpError) {return errorOf(error, rid);}
    console.error(`code-api failed: ${errorForLog(error)}`);
    return errorResponse(500, "INTERNAL", "internal error", rid);
  }
}

async function route(request: Request, url: URL, path: string, verified: VerifiedCodeCall, deps: CodeDeps, rid: string): Promise<Response> {
  const { store, host, now } = deps;
  const at = now().toISOString();
  if (request.method === "POST" && path === "/internal/code/sessions") {
    return createSession(deps, verified, true, at, rid);
  }
  const end = END_RUN.exec(path);
  if (end && request.method === "POST") {
    const id = parseUuid(end[1] ?? "");
    if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    if (readJson(verified.rawBody).code !== "CODE_KEY_DELETED") {throw fieldError("code", "must be CODE_KEY_DELETED");}
    return forward(host, id, verified.userId, "/end", "POST", JSON.stringify({ code: "CODE_KEY_DELETED" }));
  }
  if (path === "/api/v1/code/plugins" && request.method === "GET") {
    return data(200, await listPlugins(store, verified.userId, at), rid);
  }
  const plugin = path.match(/^\/api\/v1\/code\/plugins\/([^/]+)\/(install|uninstall|enable|disable)$/);
  if (plugin && request.method === "POST") {
    let id = plugin[1] ?? "";
    try {
      id = decodeURIComponent(id);
    } catch (error) {
      if (error instanceof URIError) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
      throw error;
    }
    const action = plugin[2];
    if (action === "install") {
      const config = parseConfig(readJson(verified.rawBody).config);
      return data(200, await installPlugin(store, verified.userId, id, config, at), rid);
    }
    if (action === "uninstall") {return data(200, await uninstallPlugin(store, verified.userId, id, at), rid);}
    if (action === "enable") {return data(200, await enablePlugin(store, verified.userId, id, at), rid);}
    return data(200, await disablePlugin(store, verified.userId, id, at), rid);
  }
  if (path === CODE_ATTACHMENTS_PATH && request.method === "POST") {
    const stored = await storeUpload(store, deps.bucket, verified.userId, verified.bodyBytes, request.headers.get("content-type") || "", now(), (pdf) => {
      if (!deps.tools) {throw new HttpError(503, "NOT_CONFIGURED", "PDF checks need the CORE binding");}
      return checkPdf(deps.tools, verified.userId, pdf);
    }, request.headers.get("accept-language"), deps.readsPictures ? (picture) => {
      if (!deps.tools) {throw new HttpError(503, "NOT_CONFIGURED", "picture checks need the CORE binding");}
      return checkPicture(deps.tools, verified.userId, picture);
    } : undefined);
    return data(201, { ...presentAttachment(stored), originalRemovedReason: stored.originalRemovedReason, maskedKinds: stored.maskedKinds }, rid);
  }
  if (path === "/api/v1/code/sessions" && request.method === "GET") {
    const limit = limitOf(url);
    const sessions = await store.listSessions(verified.userId, limit);
    return data(200, sessions.map(present), rid);
  }
  if (path === "/api/v1/code/sessions" && request.method === "POST") {
    return createSession(deps, verified, false, at, rid);
  }
  const files = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/files$/);
  if (files && request.method === "GET") {return listFiles(deps, verified.userId, files[1] ?? "", url, rid);}
  const one = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)$/);
  if (one && request.method === "GET") {return getSession(store, verified.userId, one[1] ?? "", url, rid);}
  const stream = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/messages\/stream$/);
  if (stream && request.method === "POST") {
    const id = parseUuid(stream[1] ?? "");
    if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    const body = readJson(verified.rawBody);
    const model = modelFor(verified.plan, body.model, false);
    const keySource = keySourceOf(body.keySource);
    const session = await store.getSession(id);
    const next = model ?? session?.model ?? null;
    await allowModel(deps, verified.userId, next);
    // Another user's session is not looked into: the host answers 404.
    if (session?.ownerUserId === verified.userId) {await allowOwnKey(deps, verified.userId, next, keySource ?? session.keySource);}
    const attachments = attachmentIds(body.attachments);
    if (verified.idempotencyKey.length > 200) {throw fieldError("Idempotency-Key", "must be at most 200 characters");}
    const sent = { text: textOf(body), model, keySource, attachments, idempotencyKey: verified.idempotencyKey };
    return forward(host, id, verified.userId, "/message", "POST", JSON.stringify(sent), undefined, request.signal);
  }
  const active = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/stream\/active$/);
  if (active && request.method === "GET") {
    const id = parseUuid(active[1] ?? "");
    if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    return forward(host, id, verified.userId, "/active", "GET", undefined, request.headers.get("last-event-id") || "0", request.signal);
  }
  const publish = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/publish(?:\/(approve|discard))?$/);
  if (publish) {return publishRoute(request, deps, verified, publish[1] ?? "", publish[2] ?? "", rid);}
  const actions = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/actions(?:\/([^/]+)\/(approve|discard))?$/);
  if (actions) {return actionsRoute(request, url, deps, verified, actions, rid);}
  const cancel = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)\/stream\/cancel$/);
  if (cancel && request.method === "POST") {
    const id = parseUuid(cancel[1] ?? "");
    if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    return forward(host, id, verified.userId, "/cancel", "POST");
  }
  return errorResponse(404, "NOT_FOUND", "resource not found", rid);
}

/** GET reads the publish; approve and discard go to the session object, which owns the container. */
async function publishRoute(request: Request, deps: CodeDeps, verified: VerifiedCodeCall, rawId: string, action: string, rid: string): Promise<Response> {
  const id = parseUuid(rawId);
  if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!action && request.method === "GET") {
    const session = await deps.store.getSession(id);
    if (!session || session.ownerUserId !== verified.userId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    const found = await deps.store.getPublish(id);
    if (!found) {throw new HttpError(404, "NO_PUBLISH", "there is nothing to publish");}
    return data(200, presentPublish(found), rid);
  }
  if (action === "approve" && request.method === "POST") {
    if (!verified.idempotencyKey) {throw fieldError("Idempotency-Key", "is required");}
    if (verified.idempotencyKey.length > 200) {throw fieldError("Idempotency-Key", "must be at most 200 characters");}
    return forward(deps.host, id, verified.userId, "/publish/approve", "POST", JSON.stringify({ idempotencyKey: verified.idempotencyKey }));
  }
  if (action === "discard" && request.method === "POST") {return forward(deps.host, id, verified.userId, "/publish/discard", "POST");}
  return errorResponse(404, "NOT_FOUND", "resource not found", rid);
}

/** GET lists the session's actions; approve and discard go to the session object, which runs one at a time. */
async function actionsRoute(request: Request, url: URL, deps: CodeDeps, verified: VerifiedCodeCall, match: RegExpMatchArray, rid: string): Promise<Response> {
  const id = parseUuid(match[1] ?? "");
  if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const decision = match[3] ?? "";
  if (!decision && request.method === "GET") {
    const session = await deps.store.getSession(id);
    if (!session || session.ownerUserId !== verified.userId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    const raw = url.searchParams.get("status");
    const status = ACTION_STATUSES.find((item) => item === raw);
    if (raw !== null && !status) {throw fieldError("status", "must be PENDING, DONE, DISCARDED or FAILED");}
    const listed = await deps.store.listActions(id, status);
    return data(200, (await refreshMerges(deps, verified.userId, listed)).map(presentAction), rid);
  }
  const actionId = parseUuid(match[2] ?? "");
  if (!decision || !actionId || request.method !== "POST") {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (decision === "discard") {return forward(deps.host, id, verified.userId, "/actions/discard", "POST", JSON.stringify({ actionId }));}
  if (!verified.idempotencyKey) {throw fieldError("Idempotency-Key", "is required");}
  if (verified.idempotencyKey.length > 200) {throw fieldError("Idempotency-Key", "must be at most 200 characters");}
  return forward(deps.host, id, verified.userId, "/actions/approve", "POST", JSON.stringify({ actionId, idempotencyKey: verified.idempotencyKey }));
}

/** Pending merges show the pull request as it is now. Best effort: a failed read keeps the state from the proposal. */
async function refreshMerges(deps: CodeDeps, userId: string, listed: Array<Action>): Promise<Array<Action>> {
  const tools = deps.tools;
  if (!tools || !listed.some((action) => action.status === "PENDING" && action.merge)) {return listed;}
  const core = coreActions(tools, userId);
  return Promise.all(listed.map(async (action) => {
    if (action.status !== "PENDING" || !action.merge) {return action;}
    try {
      const state = await core.pullState(action.sessionId, action.merge.pr.number);
      return { ...action, merge: { ...action.merge, mergeable: state.mergeable, checks: state.checks } };
    } catch {
      return action;
    }
  }));
}

function limitOf(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (!raw) {return 50;}
  if (!/^[1-9]\d*$/.test(raw)) {throw fieldError("limit", "must be a positive integer");}
  return Math.min(Number(raw), 100);
}

function seqQuery(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") {return null;}
  if (!/^\d+$/.test(raw)) {throw fieldError(name, "must be a non-negative integer");}
  return Number(raw);
}

async function getSession(store: SessionStore, userId: string, rawId: string, url: URL, rid: string): Promise<Response> {
  const id = parseUuid(rawId);
  const session = id ? await store.getSession(id) : null;
  if (!session || session.ownerUserId !== userId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const limit = limitOf(url);
  const after = seqQuery(url, "after");
  const before = seqQuery(url, "before");
  const [events, messages, attached, usedOwnKey] = await Promise.all([
    after === null && before === null
      ? store.recentEvents(session.id, limit)
      : store.eventsAfter(session.id, after ?? 0, { before: before ?? undefined, limit }),
    store.listMessages(session.id, limit), store.sessionAttachments(session.id), store.usedOwnKey(session.id),
  ]);
  const filesOf = (messageId: string): Array<ReturnType<typeof presentAttachment>> =>
    attached.filter((item) => item.messageId === messageId).map(presentAttachment);
  return data(200, {
    ...present(session),
    usedOwnKey,
    messages: messages.map((message) => ({
      id: message.id, role: message.role, body: message.body, attachments: filesOf(message.id), createdAt: message.createdAt,
    })),
    events: events.map((event) => ({ seq: event.seq, kind: event.kind, payload: event.payload, createdAt: event.createdAt })),
  }, rid);
}

/** Files and folders of the session's repository for an @ file mention. No repository means no files. */
async function listFiles(deps: CodeDeps, userId: string, rawId: string, url: URL, rid: string): Promise<Response> {
  const id = parseUuid(rawId);
  const session = id ? await deps.store.getSession(id) : null;
  if (!session || session.ownerUserId !== userId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const query = (url.searchParams.get("query") ?? "").trim();
  if (query.length > 200) {throw fieldError("query", "must be at most 200 characters");}
  if (!session.repoFullName) {return data(200, [], rid);}
  if (!deps.tools) {throw new HttpError(503, "NOT_CONFIGURED", "code files are not configured");}
  const listed = await searchRepoFiles(deps.tools, userId, session.repoFullName, query);
  const items = Array.isArray(listed) ? listed : [];
  const out: Array<{ path: string; kind: "file" | "dir" }> = [];
  for (const item of items) {
    if (out.length >= 50) {break;}
    if (!isJsonObject(item) || typeof item.path !== "string") {continue;}
    if (item.kind === "file" || item.kind === "dir") {out.push({ path: item.path, kind: item.kind });}
  }
  return data(200, out, rid);
}

async function startStillPending(store: SessionStore, session: Session): Promise<boolean> {
  if (session.status !== "idle") {return false;}
  const messages = await store.listMessages(session.id);
  return messages.length === 0;
}

async function createSession(
  deps: CodeDeps, verified: VerifiedCodeCall, internal: boolean, at: string, rid: string,
): Promise<Response> {
  const { store, host } = deps;
  const body = readJson(verified.rawBody);
  if (internal) {
    const claimed = optionalUuid(body.userId, "userId");
    if (claimed && claimed !== verified.userId) {throw new HttpError(403, "FORBIDDEN", "user does not match the signature");}
  }
  const model = modelFor(verified.plan, body.model, true);
  await allowModel(deps, verified.userId, model);
  const keySource = (internal ? null : keySourceOf(body.keySource)) ?? "CREDITS";
  await allowOwnKey(deps, verified.userId, model, keySource);
  const attachments = attachmentIds(body.attachments);
  if (attachments.length && !textOf(body).trim()) {throw fieldError("text", "is required with attachments");}
  if (verified.idempotencyKey.length > 200) {throw fieldError("Idempotency-Key", "must be at most 200 characters");}
  const key = verified.idempotencyKey || null;
  if (key) {
    const existing = await store.findByIdempotency(verified.userId, key);
    if (existing && !await startStillPending(store, existing)) {return data(200, present(existing), rid);}
  }
  const id = crypto.randomUUID();
  await usableAttachments(store, verified.userId, id, attachments);
  const inserted = await store.insertSession({
    id,
    ownerUserId: verified.userId,
    title: titleOf(body.title),
    repoFullName: repoOf(body.repoFullName),
    conversationId: internal ? optionalUuid(body.conversationId, "conversationId") : null,
    approvalId: internal ? optionalUuid(body.approvalId, "approvalId") : null,
    botId: internal ? optionalUuid(body.botId, "botId") : null,
    model,
    keySource,
    idempotencyKey: key,
    at,
  });
  const session = inserted ?? (key ? await store.findByIdempotency(verified.userId, key) : null);
  if (!session) {throw new HttpError(500, "INTERNAL", "internal error");}
  const text = textOf(body);
  if (text.trim() && await startStillPending(store, session)) {
    const started = await forward(host, session.id, verified.userId, "/start", "POST", JSON.stringify({ text, model: session.model, keySource: session.keySource, attachments }));
    if (!started.ok) {
      const current = await store.getSession(session.id);
      if (inserted && current?.status === "idle") {await store.deleteSession(session.id);}
      return started;
    }
  }
  const fresh = await store.getSession(session.id);
  if (!fresh) {throw new HttpError(500, "INTERNAL", "internal error");}
  return data(inserted ? 201 : 200, present(fresh), rid);
}
