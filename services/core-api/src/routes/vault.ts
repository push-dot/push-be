/**
 * The secure input vault, stage 1. Two surfaces:
 *  - /api/v1/vault/*: the app (a user's bearer token). It saves what the user typed into a secure card,
 *    answers a login-method or secret-use card, and lists and deletes what the user owns.
 *  - /api/v1/internal/vault/*: the AI service (act-as). It opens a card, asks if a secret exists and, from the
 *    browser fill step only, reveals one. Reveal is the only path in the whole API that returns a value.
 * A value is never logged, never put in an error and never stored outside vault_secrets.
 */

import { enqueueResumeJob } from "../ai-jobs.ts";
import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, data, fieldError, noContent, parseUuid, requireUuid, sha256Hex, uuid5Url } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readCapped } from "../upload-body.ts";
import { dataKeyOf, openFields, openJson, sealFields, sealJson, secretAad, siteSessionAad } from "../vault/crypto.ts";
import type { SecretFields } from "../vault/crypto.ts";
import { VAULT_KINDS, normalizeDomain, payloadAsksForRefused, refusedValue, urlMatchesDomain } from "../vault/guards.ts";
import { forbidExtra } from "./conversations.ts";
import { vaultVerificationCode } from "./integrations.ts";
import { isJsonObject, readObject, textOf } from "./recruiting-shared.ts";

const SECRETS = "/api/v1/vault/secrets";
const INTERNAL = "/api/v1/internal/vault/";
const REQUEST_MS = 10 * 60 * 1000;
const REVEAL_WINDOW_MS = 5 * 60 * 1000;
const LIST_LIMIT = 200;
const SESSION_BODY_MAX = 256 * 1024;
const GOOGLE_HOST = /(^|\.)google\.[a-z.]+$/i;

const KINDS = ["login", "otp", "secret"] as const;
const MODES = ["persistent", "ephemeral"] as const;
type SecretKind = (typeof KINDS)[number];

// What each kind may carry. The first name of each list is required.
const FIELDS: Record<SecretKind, ReadonlyArray<string>> = {
  login: ["password", "username"],
  otp: ["code"],
  secret: ["value"],
};
const FIELD_MAX = 2000;

const notFound = (): HttpError => new HttpError(404, "REQUEST_NOT_FOUND", "request not found");
const refused = (): HttpError => new HttpError(400, "SECRET_KIND_REFUSED", "this kind of value cannot be saved here");
const revealRefused = (code: string): HttpError => new HttpError(403, code, "the secret cannot be used here");

/** The calls that never go through the idempotency store: one holds a secret in its body, one returns a secret. */
export const skipsIdempotency = (method: string, path: string): boolean =>
  method === "POST" && (path === SECRETS || /^\/api\/v1\/internal\/vault\/secrets\/[^/]+\/reveal$/.test(path));

export const isVaultInternal = (path: string): boolean => path.startsWith(INTERNAL);

const inTransaction = (ctx: Ctx) => ctx.deps.transaction ?? (<T>(work: (q: Query) => Promise<T>) => work(ctx.deps.query));

const oneOf = <T extends string>(allowed: ReadonlyArray<T>, value: unknown, field: string): T => {
  const found = allowed.find((item) => item === value);
  if (!found) {throw fieldError(field, `must be one of ${allowed.join(", ")}`);}
  return found;
};

const jsonOf = (value: unknown): JsonObject => {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return {}; }
  }
  return isJsonObject(raw) ? raw : {};
};

type Site = { domain: string; name: string };

const siteOf = (raw: unknown, field: string): Site | null => {
  if (raw === null || raw === undefined) {return null;}
  if (!isJsonObject(raw)) {throw fieldError(field, "must be an object");}
  forbidExtra(raw, ["domain", "name"]);
  if (typeof raw.domain !== "string") {throw fieldError(`${field}.domain`, "must be a site domain");}
  const domain = normalizeDomain(raw.domain);
  if (!domain) {throw fieldError(`${field}.domain`, "must be a site domain");}
  const name = raw.name === undefined || raw.name === null ? domain : textOf(raw.name, `${field}.name`, 1, 80);
  return { domain, name };
};

const siteJson = (site: Site | null): JsonObject | null => (site ? { domain: site.domain, name: site.name } : null);

const payloadSite = (payload: JsonObject): Site | null => {
  const raw = payload.site;
  if (!isJsonObject(raw) || typeof raw.domain !== "string") {return null;}
  return { domain: raw.domain, name: typeof raw.name === "string" ? raw.name : raw.domain };
};

// ---------------------------------------------------------------- requests (approvals rows of the three vault kinds)

type VaultRequest = { id: string; kind: string; conversationId: string | null; payload: JsonObject; expiresAt: string | null };

const OPEN = "SELECT id, status, kind, expires_at, conversation_id, tool_args FROM approvals WHERE id = $1 AND user_id = $2 AND kind = ANY($3::text[])";
const CLAIM = `UPDATE approvals SET status = $2, option_id = $3, decided_at = $4::timestamptz, decided_by = $5, updated_at = $4::timestamptz, revision = revision + 1
  WHERE id = $1 AND user_id = $5 AND status = 'PENDING' AND (expires_at IS NULL OR expires_at > $4::timestamptz) RETURNING id`;
const REOPEN = "UPDATE approvals SET status = 'PENDING', option_id = NULL, decided_at = NULL, decided_by = NULL, updated_at = $3::timestamptz WHERE id = $1 AND user_id = $2 AND status <> 'PENDING'";

/** The caller's own pending request of one of these kinds. 404 unknown, 410 expired, 409 already answered. */
const pendingRequest = async (ctx: Ctx, raw: unknown, kinds: ReadonlyArray<string>): Promise<VaultRequest> => {
  if (typeof raw !== "string") {throw fieldError("requestId", "must be a uuid");}
  const id = requireUuid(raw, "requestId");
  const row = await one(ctx.deps.query, OPEN, [id, ctx.user.id, kinds]);
  if (!row) {throw notFound();}
  const expired = row.status === "EXPIRED"
    || (row.status === "PENDING" && row.expires_at !== null && row.expires_at !== undefined && Date.parse(String(row.expires_at)) <= ctx.now.getTime());
  if (expired) {
    await query(ctx.deps.query, "UPDATE approvals SET status = 'EXPIRED', updated_at = $2::timestamptz WHERE id = $1 AND status = 'PENDING'", [id, ctx.now.toISOString()]);
    throw new HttpError(410, "REQUEST_EXPIRED", "request expired");
  }
  if (row.status !== "PENDING") {throw new HttpError(409, "REQUEST_NOT_PENDING", "request already answered");}
  return {
    id,
    kind: String(row.kind),
    conversationId: row.conversation_id === null || row.conversation_id === undefined ? null : String(row.conversation_id),
    payload: jsonOf(row.tool_args),
    expiresAt: ts(row.expires_at),
  };
};

const claim = async (q: Query, ctx: Ctx, req: VaultRequest, status: "APPROVED" | "REJECTED", optionId: string): Promise<void> => {
  const row = await one(q, CLAIM, [req.id, status, optionId, ctx.now.toISOString(), ctx.user.id]);
  if (!row) {throw new HttpError(409, "REQUEST_NOT_PENDING", "request already answered");}
};

/** Wakes the run that waits on the card. A failure gives the card back, and `undo` takes back what the answer wrote. */
const resumeRun = async (ctx: Ctx, req: VaultRequest, resume: JsonObject, undo: () => Promise<void> = async () => undefined): Promise<void> => {
  if (!req.conversationId) {return;}
  try {
    await enqueueResumeJob(ctx, {
      conversationId: req.conversationId, userId: ctx.user.id, payload: { resume: { approvalId: req.id, ...resume } }, idempotencyKey: `approval:${req.id}`,
    });
  } catch (error) {
    await undo();
    await query(ctx.deps.query, REOPEN, [req.id, ctx.user.id, ctx.now.toISOString()]);
    throw error;
  }
};

// ---------------------------------------------------------------- the app: secrets

const identityOf = (payload: JsonObject): boolean => payload.identity === true;

const fieldsOf = (raw: unknown, kind: SecretKind): SecretFields => {
  if (!isJsonObject(raw)) {throw fieldError("fields", "must be an object");}
  const names = FIELDS[kind];
  forbidExtra(raw, [...names]);
  const out: SecretFields = {};
  for (const name of names) {
    const value = raw[name];
    if (value === undefined || value === null || value === "") {
      if (name === names[0]) {throw fieldError(`fields.${name}`, "is required");}
      continue;
    }
    if (typeof value !== "string" || value.length > FIELD_MAX) {throw fieldError(`fields.${name}`, `must be a string of at most ${FIELD_MAX} characters`);}
    out[name] = value;
  }
  return out;
};

export const saveSecret = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId", "kind", "site", "mode", "fields", "identityConsent"]);
  const kind = oneOf(KINDS, body.kind, "kind");
  const mode = oneOf(MODES, body.mode, "mode");
  const site = siteOf(body.site, "site");
  const fields = fieldsOf(body.fields, kind);
  const req = await pendingRequest(ctx, body.requestId, ["SECURE_INPUT"]);
  // The card the AI opened says what it asks for; the app may not answer with something else.
  const asked = req.payload;
  if (asked.kind !== kind) {throw fieldError("kind", "does not match the request");}
  if (asked.mode !== mode) {throw fieldError("mode", "does not match the request");}
  const cardSite = payloadSite(asked);
  if (cardSite && (!site || site.domain !== cardSite.domain)) {throw fieldError("site.domain", "does not match the request");}
  const bound = site ?? cardSite;
  if (kind === "login" && !bound) {throw fieldError("site.domain", "is required for a login");}
  if (Object.values(fields).some(refusedValue)) {throw refused();}
  if (identityOf(asked) && body.identityConsent !== true) {
    throw new HttpError(403, "IDENTITY_CONSENT_REQUIRED", "consent is required for an identity document");
  }
  const domain = bound ? bound.domain : null;
  const label = typeof asked.label === "string" ? asked.label : "";
  const secretRef = crypto.randomUUID();
  const expiresAt = mode === "ephemeral" ? new Date(ctx.now.getTime() + REQUEST_MS).toISOString() : null;
  await inTransaction(ctx)(async (q) => {
    const dataKey = await dataKeyOf(q, ctx.env.VAULT_MASTER_KEY, ctx.user.id, true);
    if (!dataKey) {throw new HttpError(500, "INTERNAL", "internal error");}
    const sealed = await sealFields(dataKey.key, dataKey.version, secretAad(ctx.user.id, secretRef, kind, domain), fields);
    // One login per site: a new one replaces the old.
    if (kind === "login") {await query(q, "DELETE FROM vault_secrets WHERE user_id = $1 AND kind = 'login' AND site_domain = $2", [ctx.user.id, domain]);}
    await query(q,
      "INSERT INTO vault_secrets (id, user_id, kind, label, site_domain, mode, ciphertext, nonce, key_version, identity, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, decode($7, 'base64'), decode($8, 'base64'), $9, $10, $11::timestamptz, $12::timestamptz)",
      [secretRef, ctx.user.id, kind, label, domain, mode, sealed.ciphertext, sealed.nonce, sealed.keyVersion, identityOf(asked), ctx.now.toISOString(), expiresAt]);
    await claim(q, ctx, req, "APPROVED", "done");
  });
  await resumeRun(ctx, req, { optionId: "done", secretRef }, async () => { await query(ctx.deps.query, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2", [secretRef, ctx.user.id]); });
  return data(201, { secretRef, status: "saved" }, ctx.rid);
};

const answer = async (ctx: Ctx, status: "APPROVED" | "REJECTED", optionId: string, req: VaultRequest): Promise<void> => {
  await claim(ctx.deps.query, ctx, req, status, optionId);
  await resumeRun(ctx, req, { optionId });
};

export const cancelRequest = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId"]);
  const req = await pendingRequest(ctx, body.requestId, ["SECURE_INPUT", "LOGIN_METHOD"]);
  await answer(ctx, "REJECTED", "canceled", req);
  return data(200, { requestId: req.id, status: "canceled" }, ctx.rid);
};

const SECRET_ITEMS = `SELECT s.id, s.kind, s.label, s.site_domain, s.mode, s.created_at, s.last_used_at, l.name AS site_name
  FROM vault_secrets s LEFT JOIN site_logins l ON l.user_id = s.user_id AND l.domain = s.site_domain
  WHERE s.user_id = $1 AND (s.expires_at IS NULL OR s.expires_at > $2::timestamptz)
  ORDER BY s.created_at DESC, s.id LIMIT ${LIST_LIMIT}`;

const secretItem = (row: Row): JsonObject => ({
  secretRef: String(row.id),
  kind: String(row.kind),
  label: String(row.label),
  site: row.site_domain === null || row.site_domain === undefined ? null : { domain: String(row.site_domain), name: String(row.site_name ?? row.site_domain) },
  mode: String(row.mode),
  createdAt: ts(row.created_at),
  lastUsedAt: ts(row.last_used_at),
});

export const listSecrets = async (ctx: Ctx): Promise<Response> => {
  const rows = await query(ctx.deps.query, SECRET_ITEMS, [ctx.user.id, ctx.now.toISOString()]);
  return data(200, { items: rows.rows.map(secretItem) }, ctx.rid);
};

export const deleteSecret = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const ref = requireUuid(refRaw, "secretRef");
  await query(ctx.deps.query, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2", [ref, ctx.user.id]);
  return noContent(ctx.rid);
};

// ---------------------------------------------------------------- the app: sites and login methods

const METHODS = ["google", "password"] as const;

const googleOf = async (ctx: Ctx): Promise<{ connected: boolean; email: string | null }> => {
  const [integration, user] = await Promise.all([
    one(ctx.deps.query, "SELECT 1 AS present FROM google_integrations WHERE user_id = $1", [ctx.user.id]),
    one(ctx.deps.query, "SELECT email, provider FROM users WHERE id = $1", [ctx.user.id]),
  ]);
  const email = user && user.provider === "google" && typeof user.email === "string" && user.email ? user.email : null;
  return { connected: Boolean(integration), email: integration ? email : null };
};

const siteItem = (row: Row): JsonObject => ({
  domain: String(row.domain),
  name: String(row.name),
  method: String(row.method),
  connectedAt: ts(row.connected_at),
  lastLoginAt: ts(row.last_login_at),
});

const SITE_COLS = "domain, name, method, connected_at, last_login_at";

export const listSites = async (ctx: Ctx): Promise<Response> => {
  const [rows, google] = await Promise.all([
    query(ctx.deps.query, `SELECT ${SITE_COLS} FROM site_logins WHERE user_id = $1 ORDER BY connected_at DESC, domain LIMIT ${LIST_LIMIT}`, [ctx.user.id]),
    googleOf(ctx),
  ]);
  return data(200, { googleConnected: google.connected, googleEmail: google.email, items: rows.rows.map(siteItem) }, ctx.rid);
};

const requireGoogle = async (ctx: Ctx): Promise<void> => {
  if (!(await googleOf(ctx)).connected) {throw new HttpError(409, "GOOGLE_NOT_CONNECTED", "no Google account is connected");}
};

export const answerLoginMethod = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId", "method"]);
  const method = oneOf(METHODS, body.method, "method");
  const req = await pendingRequest(ctx, body.requestId, ["LOGIN_METHOD"]);
  const site = payloadSite(req.payload);
  if (!site) {throw new HttpError(500, "INTERNAL", "internal error");}
  if (method === "google") {await requireGoogle(ctx);}
  await inTransaction(ctx)(async (q) => {
    await query(q,
      "INSERT INTO site_logins (user_id, domain, name, method, connected_at) VALUES ($1, $2, $3, $4, $5::timestamptz) ON CONFLICT (user_id, domain) DO UPDATE SET method = EXCLUDED.method, name = EXCLUDED.name",
      [ctx.user.id, site.domain, site.name, method, ctx.now.toISOString()]);
    await claim(q, ctx, req, "APPROVED", method);
  });
  await resumeRun(ctx, req, { optionId: method });
  return data(200, { requestId: req.id, method }, ctx.rid);
};

const siteDomain = (raw: string): string => {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw fieldError("domain", "must be a site domain"); }
  const domain = normalizeDomain(decoded);
  if (!domain) {throw fieldError("domain", "must be a site domain");}
  return domain;
};

export const patchSite = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = siteDomain(domainRaw);
  const body = await readObject(ctx.request);
  forbidExtra(body, ["method"]);
  const method = oneOf(METHODS, body.method, "method");
  if (method === "google") {await requireGoogle(ctx);}
  const row = await one(ctx.deps.query,
    `UPDATE site_logins SET method = $3 WHERE user_id = $1 AND domain = $2 RETURNING ${SITE_COLS}`, [ctx.user.id, domain, method]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return data(200, siteItem(row), ctx.rid);
};

/** Disconnect: the site's secrets, its stored cookies and its login method go in one transaction. */
export const deleteSite = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = siteDomain(domainRaw);
  await inTransaction(ctx)(async (q) => {
    await query(q, "DELETE FROM vault_secrets WHERE user_id = $1 AND site_domain = $2", [ctx.user.id, domain]);
    await query(q, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
    await query(q, "DELETE FROM site_logins WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  });
  return noContent(ctx.rid);
};

// ---------------------------------------------------------------- the AI: a site's stored cookies (stage 2)

const badSite = (): HttpError => new HttpError(400, "BAD_SITE", "invalid site domain");
const sessionNotFound = (): HttpError => new HttpError(404, "SESSION_NOT_FOUND", "no stored session for this site");

const sessionDomain = (raw: string): string => {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw badSite(); }
  const domain = normalizeDomain(decoded);
  if (!domain) {throw badSite();}
  return domain;
};

const isGoogleHost = (host: string): boolean => GOOGLE_HOST.test(host) || host === "accounts.google.com";

// Cookie domains are case-insensitive and may carry a leading dot; a trailing dot is the same host.
const cookieHost = (raw: unknown): string | null => {
  if (typeof raw !== "string") {return null;}
  const host = raw.trim().replace(/^\.+/, "").replace(/\.$/, "").toLowerCase();
  return host || null;
};

const isSiteHost = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const sessionCookies = (raw: unknown, domain: string): Array<unknown> => {
  if (!Array.isArray(raw)) {throw fieldError("cookies", "must be an array");}
  return raw.filter((cookie) => {
    if (!isJsonObject(cookie)) {return false;}
    const host = cookieHost(cookie.domain);
    return host !== null && !isGoogleHost(host) && isSiteHost(host, domain);
  });
};

const sessionOrigins = (raw: unknown, domain: string): Array<unknown> => {
  if (raw === undefined || raw === null) {return [];}
  if (!Array.isArray(raw)) {throw fieldError("origins", "must be an array");}
  return raw.filter((entry) => isJsonObject(entry) && typeof entry.origin === "string" && urlMatchesDomain(entry.origin, domain));
};

const readSessionBody = async (request: Request): Promise<JsonObject> => {
  const raw = new TextDecoder().decode(await readCapped(request, SESSION_BODY_MAX));
  if (!raw) {throw new HttpError(400, "VALIDATION_ERROR", "request body required");}
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isJsonObject(parsed)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return parsed;
};

const saveSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  if (isGoogleHost(domain)) {throw new HttpError(400, "GOOGLE_COOKIE_REFUSED", "a Google session is never stored");}
  const body = await readSessionBody(ctx.request);
  forbidExtra(body, ["cookies", "origins"]);
  const cookies = sessionCookies(body.cookies, domain);
  const origins = sessionOrigins(body.origins, domain);
  const login = await one(ctx.deps.query, "SELECT 1 AS ok FROM site_logins WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  if (!login) {throw new HttpError(409, "LOGIN_METHOD_REQUIRED", "choose a login method for this site first");}
  await inTransaction(ctx)(async (q) => {
    const dataKey = await dataKeyOf(q, ctx.env.VAULT_MASTER_KEY, ctx.user.id, true);
    if (!dataKey) {throw new HttpError(500, "INTERNAL", "internal error");}
    const sealed = await sealJson(dataKey.key, dataKey.version, siteSessionAad(ctx.user.id, domain), { cookies, origins });
    await query(q,
      `INSERT INTO site_sessions (user_id, domain, ciphertext, nonce, key_version, updated_at)
       VALUES ($1, $2, decode($3, 'base64'), decode($4, 'base64'), $5, $6::timestamptz)
       ON CONFLICT (user_id, domain) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, nonce = EXCLUDED.nonce,
         key_version = EXCLUDED.key_version, updated_at = EXCLUDED.updated_at`,
      [ctx.user.id, domain, sealed.ciphertext, sealed.nonce, sealed.keyVersion, ctx.now.toISOString()]);
  });
  return noContent(ctx.rid);
};

const readSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  const row = await one(ctx.deps.query,
    "SELECT key_version, encode(ciphertext, 'base64') AS ciphertext, encode(nonce, 'base64') AS nonce FROM site_sessions WHERE user_id = $1 AND domain = $2",
    [ctx.user.id, domain]);
  if (!row) {throw sessionNotFound();}
  const dataKey = await dataKeyOf(ctx.deps.query, ctx.env.VAULT_MASTER_KEY, ctx.user.id, false);
  if (!dataKey) {throw sessionNotFound();}
  const stored = await openJson(dataKey.key, siteSessionAad(ctx.user.id, domain), String(row.ciphertext), String(row.nonce));
  const res = data(200, {
    cookies: Array.isArray(stored.cookies) ? stored.cookies : [],
    origins: Array.isArray(stored.origins) ? stored.origins : [],
  }, ctx.rid);
  res.headers.set("cache-control", "no-store");
  return res;
};

const deleteSiteSession = async (ctx: Ctx, domainRaw: string): Promise<Response> => {
  const domain = sessionDomain(domainRaw);
  await query(ctx.deps.query, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
  return noContent(ctx.rid);
};

export const answerSecretUse = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId", "approved"]);
  if (typeof body.approved !== "boolean") {throw fieldError("approved", "must be true or false");}
  const req = await pendingRequest(ctx, body.requestId, ["SECRET_USE"]);
  await answer(ctx, body.approved ? "APPROVED" : "REJECTED", body.approved ? "approved" : "denied", req);
  return data(200, { requestId: req.id, status: body.approved ? "approved" : "denied" }, ctx.rid);
};

// ---------------------------------------------------------------- the app: open requests after a reload

const CARD_TYPES = new Map([["SECURE_INPUT", "request_secure_input"], ["LOGIN_METHOD", "request_login_method"], ["SECRET_USE", "request_secret_use"]]);

export const listRequests = async (ctx: Ctx): Promise<Response> => {
  if (ctx.url.searchParams.get("status") !== "pending") {throw fieldError("status", "must be pending");}
  const [rows, google] = await Promise.all([
    query(ctx.deps.query,
      `SELECT id, kind, expires_at, tool_args FROM approvals WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING' AND (expires_at IS NULL OR expires_at > $3::timestamptz)
       ORDER BY created_at DESC, id LIMIT ${LIST_LIMIT}`,
      [ctx.user.id, VAULT_KINDS, ctx.now.toISOString()]),
    googleOf(ctx),
  ]);
  const items = rows.rows.map((row): JsonObject => {
    const payload = jsonOf(row.tool_args);
    const kind = String(row.kind);
    const frame: JsonObject = { type: CARD_TYPES.get(kind) ?? kind, requestId: String(row.id) };
    if (kind === "SECURE_INPUT") {
      Object.assign(frame, { kind: payload.kind ?? null, label: payload.label ?? "", site: payload.site ?? null, mode: payload.mode ?? "persistent", identity: payload.identity === true });
    } else if (kind === "LOGIN_METHOD") {
      Object.assign(frame, { site: payload.site ?? null, google: google.connected ? { email: google.email } : null });
    } else {
      Object.assign(frame, { secretRef: payload.secretRef ?? null, site: payload.site ?? null, label: payload.label ?? "" });
    }
    frame.status = "pending";
    frame.expiresAt = ts(row.expires_at);
    return frame;
  });
  return data(200, { items }, ctx.rid);
};

// ---------------------------------------------------------------- the AI: open a card, ask about a secret, reveal

const AI_KINDS = ["SECURE_INPUT", "LOGIN_METHOD", "SECRET_USE"] as const;

const OPTIONS: Record<(typeof AI_KINDS)[number], Array<JsonObject>> = {
  SECURE_INPUT: [{ id: "done", label: "완료" }, { id: "canceled", label: "취소" }],
  LOGIN_METHOD: [{ id: "google", label: "Google 계정으로 로그인" }, { id: "password", label: "아이디·비밀번호 입력" }, { id: "canceled", label: "취소" }],
  SECRET_USE: [{ id: "approved", label: "허용" }, { id: "denied", label: "거부" }],
};

const CARD_TITLES: Record<(typeof AI_KINDS)[number], string> = { SECURE_INPUT: "보안 입력", LOGIN_METHOD: "로그인 방법", SECRET_USE: "저장한 정보 사용" };

const OWN_SECRET = `SELECT s.id, s.kind, s.label, s.site_domain, s.mode, s.expires_at, l.name AS site_name
  FROM vault_secrets s LEFT JOIN site_logins l ON l.user_id = s.user_id AND l.domain = s.site_domain
  WHERE s.id = $1 AND s.user_id = $2 AND (s.expires_at IS NULL OR s.expires_at > $3::timestamptz)`;

const requestPayload = async (ctx: Ctx, kind: (typeof AI_KINDS)[number], raw: JsonObject): Promise<JsonObject> => {
  if (kind === "SECURE_INPUT") {
    forbidExtra(raw, ["kind", "label", "site", "mode", "identity"]);
    const secretKind = oneOf(KINDS, raw.kind, "payload.kind");
    const site = siteOf(raw.site, "payload.site");
    if (secretKind === "login" && !site) {throw fieldError("payload.site", "is required for a login");}
    const identity = raw.identity === undefined ? false : raw.identity;
    if (typeof identity !== "boolean") {throw fieldError("payload.identity", "must be true or false");}
    return { kind: secretKind, label: textOf(raw.label, "payload.label", 1, 100), site: siteJson(site), mode: oneOf(MODES, raw.mode ?? "persistent", "payload.mode"), identity };
  }
  if (kind === "LOGIN_METHOD") {
    forbidExtra(raw, ["site"]);
    const site = siteOf(raw.site, "payload.site");
    if (!site) {throw fieldError("payload.site", "is required");}
    return { site: siteJson(site) };
  }
  forbidExtra(raw, ["secretRef"]);
  const ref = requireUuid(String(raw.secretRef ?? ""), "payload.secretRef");
  const secret = await one(ctx.deps.query, OWN_SECRET, [ref, ctx.user.id, ctx.now.toISOString()]);
  if (!secret) {throw new HttpError(404, "SECRET_NOT_FOUND", "secret not found");}
  const domain = secret.site_domain === null || secret.site_domain === undefined ? null : String(secret.site_domain);
  return { secretRef: ref, label: String(secret.label), site: domain ? { domain, name: String(secret.site_name ?? domain) } : null };
};

const createRequest = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["conversationId", "jobId", "kind", "payload"]);
  const kind = oneOf(AI_KINDS, body.kind, "kind");
  const raw = isJsonObject(body.payload) ? body.payload : null;
  if (!raw) {throw fieldError("payload", "must be an object");}
  if (payloadAsksForRefused(raw)) {throw refused();}
  const conversationId = requireUuid(String(body.conversationId ?? ""), "conversationId");
  const jobId = requireUuid(String(body.jobId ?? ""), "jobId");
  const payload = await requestPayload(ctx, kind, raw);
  const owned = await one(ctx.deps.query,
    "SELECT 1 AS ok FROM conversations c WHERE c.id = $1 AND c.user_id = $2 AND c.company_id IS NULL AND EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = $3 AND j.user_id = $2 AND j.conversation_id = c.id)",
    [conversationId, ctx.user.id, jobId]);
  if (!owned) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  // The AI tool body re-runs on resume: the same Idempotency-Key names the same request.
  const retryKey = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  const requestId = retryKey ? await uuid5Url(`push:vault:request:${ctx.user.id}:${retryKey}`) : crypto.randomUUID();
  const expiresAt = new Date(ctx.now.getTime() + REQUEST_MS).toISOString();
  const options = JSON.stringify(OPTIONS[kind]);
  const made = await one(ctx.deps.query,
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, expires_at, conversation_id, title, options, tool_args, job_id, created_at, updated_at)
     VALUES ($1, $2, $3, $1, $4, 'PENDING', $5::timestamptz, $6, $7, $8::jsonb, $9::jsonb, $10, $11::timestamptz, $11::timestamptz)
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [requestId, ctx.user.id, kind, await sha256Hex(options), expiresAt, conversationId, typeof payload.label === "string" ? payload.label : CARD_TITLES[kind], options, JSON.stringify(payload), jobId, ctx.now.toISOString()]);
  if (!made) {
    const same = await one(ctx.deps.query, "SELECT expires_at FROM approvals WHERE id = $1 AND user_id = $2", [requestId, ctx.user.id]);
    if (!same) {throw new HttpError(409, "CONFLICT", "request conflict");}
    return data(200, { requestId, expiresAt: ts(same.expires_at) }, ctx.rid);
  }
  return data(201, { requestId, expiresAt: ts(expiresAt) }, ctx.rid);
};

const secretStatus = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const gone = { kind: null, domain: null, mode: null, exists: false };
  const ref = refRaw.toLowerCase();
  const row = /^[0-9a-f-]{36}$/.test(ref) ? await one(ctx.deps.query, OWN_SECRET, [ref, ctx.user.id, ctx.now.toISOString()]) : null;
  if (!row) {return data(200, gone, ctx.rid);}
  return data(200, { kind: String(row.kind), domain: row.site_domain === null || row.site_domain === undefined ? null : String(row.site_domain), mode: String(row.mode), exists: true }, ctx.rid);
};

const APPROVED_USE = `SELECT 1 AS ok FROM approvals WHERE user_id = $1 AND kind = 'SECRET_USE' AND status = 'APPROVED' AND option_id = 'approved'
  AND tool_args->>'secretRef' = $2 AND decided_at >= $3::timestamptz LIMIT 1`;

const SECRET_ROW = `SELECT id, kind, site_domain, mode, expires_at, key_version, encode(ciphertext, 'base64') AS ciphertext, encode(nonce, 'base64') AS nonce
  FROM vault_secrets WHERE id = $1 AND user_id = $2`;

/**
 * The only route that returns a value. Every refusal is a 403 with a code and no value. A secret is shown
 * only to the user it belongs to, with a SECRET_USE approval of the last 5 minutes, and a login only to the
 * host it is bound to.
 */
const revealSecret = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["url"]);
  const ref = refRaw.toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(ref)) {throw revealRefused("SECRET_NOT_FOUND");}
  const row = await one(ctx.deps.query, SECRET_ROW, [ref, ctx.user.id]);
  if (!row) {throw revealRefused("SECRET_NOT_FOUND");}
  if (row.expires_at !== null && row.expires_at !== undefined && Date.parse(String(row.expires_at)) <= ctx.now.getTime()) {
    await query(ctx.deps.query, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2", [ref, ctx.user.id]);
    throw revealRefused("SECRET_EXPIRED");
  }
  const approved = await one(ctx.deps.query, APPROVED_USE, [ctx.user.id, ref, new Date(ctx.now.getTime() - REVEAL_WINDOW_MS).toISOString()]);
  if (!approved) {throw revealRefused("SECRET_USE_NOT_APPROVED");}
  const domain = row.site_domain === null || row.site_domain === undefined ? null : String(row.site_domain);
  // A secret is injected only on the exact site it is bound to; one saved without a site is never shown.
  if (domain === null) {throw revealRefused("DOMAIN_REQUIRED");}
  if (typeof body.url !== "string" || !urlMatchesDomain(body.url, domain)) {throw revealRefused("DOMAIN_MISMATCH");}
  const kind = String(row.kind);
  const dataKey = await dataKeyOf(ctx.deps.query, ctx.env.VAULT_MASTER_KEY, ctx.user.id, false);
  if (!dataKey) {throw revealRefused("SECRET_NOT_FOUND");}
  const fields = await openFields(dataKey.key, secretAad(ctx.user.id, ref, kind, domain), String(row.ciphertext), String(row.nonce));
  // One look for an ephemeral secret: the delete is the claim, so two reveals cannot both succeed.
  const spent = row.mode === "ephemeral"
    ? await one(ctx.deps.query, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2 RETURNING id", [ref, ctx.user.id])
    : await one(ctx.deps.query, "UPDATE vault_secrets SET last_used_at = $3::timestamptz WHERE id = $1 AND user_id = $2 RETURNING id", [ref, ctx.user.id, ctx.now.toISOString()]);
  if (!spent) {throw revealRefused("SECRET_NOT_FOUND");}
  const res = data(200, { fields }, ctx.rid);
  res.headers.set("cache-control", "no-store");
  return res;
};

export const dispatchVaultInternal = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (method === "POST" && path === `${INTERNAL}requests`) {return createRequest(ctx);}
  const status = path.match(/^\/api\/v1\/internal\/vault\/secrets\/([^/]+)\/status$/);
  if (method === "GET" && status) {return secretStatus(ctx, status[1]);}
  const reveal = path.match(/^\/api\/v1\/internal\/vault\/secrets\/([^/]+)\/reveal$/);
  if (method === "POST" && reveal) {return revealSecret(ctx, reveal[1]);}
const verification = path.match(/^\/api\/v1\/internal\/vault\/sites\/([^/]+)\/verification-code$/);
  if (method === "POST" && verification) {return vaultVerificationCode(ctx, verification[1]);}
  const siteSession = path.match(/^\/api\/v1\/internal\/vault\/site-sessions\/([^/]+)$/);
  if (siteSession) {
    if (method === "PUT") {return saveSiteSession(ctx, siteSession[1]);}
    if (method === "GET") {return readSiteSession(ctx, siteSession[1]);}
    if (method === "DELETE") {return deleteSiteSession(ctx, siteSession[1]);}
  }
  return null;
};

export const dispatchVault = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (!path.startsWith("/api/v1/vault/")) {return null;}
  if (path === SECRETS) {
    if (method === "POST") {return saveSecret(ctx);}
    if (method === "GET") {return listSecrets(ctx);}
  }
  if (method === "POST" && path === `${SECRETS}/cancel`) {return cancelRequest(ctx);}
  const secret = path.match(/^\/api\/v1\/vault\/secrets\/([^/]+)$/);
  if (method === "DELETE" && secret) {return deleteSecret(ctx, secret[1]);}
  if (method === "POST" && path === "/api/v1/vault/login-method") {return answerLoginMethod(ctx);}
  if (method === "GET" && path === "/api/v1/vault/sites") {return listSites(ctx);}
  const site = path.match(/^\/api\/v1\/vault\/sites\/([^/]+)$/);
  if (method === "PATCH" && site) {return patchSite(ctx, site[1]);}
  if (method === "DELETE" && site) {return deleteSite(ctx, site[1]);}
  if (method === "POST" && path === "/api/v1/vault/secret-use") {return answerSecretUse(ctx);}
  if (method === "GET" && path === "/api/v1/vault/requests") {return listRequests(ctx);}
  return null;
};

/** The hourly sweep: an ephemeral secret nobody revealed is gone after its 10 minutes. */
export const purgeEphemeral = async (run: Query, now: Date): Promise<void> => {
  await query(run, "DELETE FROM vault_secrets WHERE expires_at IS NOT NULL AND expires_at <= $1::timestamptz", [now.toISOString()]);
};
