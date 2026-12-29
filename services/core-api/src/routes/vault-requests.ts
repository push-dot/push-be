import { enqueueResumeJob } from "../ai-jobs.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, data, fieldError, parseUuid, requireUuid, sha256Hex, uuid5Url } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { langOf } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";
import { VAULT_KINDS, payloadAsksForRefused } from "../vault/guards.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { isJsonObject, readObject, textOf } from "./recruiting-shared.ts";
import { notFound, jsonOf, inTransaction, LIST_LIMIT, oneOf, KINDS, siteOf, siteJson, MODES, refused } from "./vault-shared.ts";

export const REQUEST_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------- requests (approvals rows of the three vault kinds)

type VaultRequest = { id: string; kind: string; conversationId: string | null; payload: JsonObject; expiresAt: string | null };

const OPEN = "SELECT id, status, kind, expires_at, conversation_id, tool_args FROM approvals WHERE id = $1 AND user_id = $2 AND kind = ANY($3::text[])";
const CLAIM = `UPDATE approvals SET status = $2, option_id = $3, decided_at = $4::timestamptz, decided_by = $5, updated_at = $4::timestamptz, revision = revision + 1
  WHERE id = $1 AND user_id = $5 AND status = 'PENDING' AND (expires_at IS NULL OR expires_at > $4::timestamptz) RETURNING id`;

/** The caller's own pending request of one of these kinds. 404 unknown, 410 expired, 409 already answered. */
export const pendingRequest = async (ctx: Ctx, raw: unknown, kinds: ReadonlyArray<string>): Promise<VaultRequest> => {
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

export const claim = async (q: Query, ctx: Ctx, req: VaultRequest, status: "APPROVED" | "REJECTED", optionId: string): Promise<void> => {
  const row = await one(q, CLAIM, [req.id, status, optionId, ctx.now.toISOString(), ctx.user.id]);
  if (!row) {throw new HttpError(409, "REQUEST_NOT_PENDING", "request already answered");}
};

/** Wakes the run that waits on the card. */
export const resumeRun = async (ctx: Ctx, req: VaultRequest, resume: JsonObject): Promise<void> => {
  if (!req.conversationId) {return;}
  await enqueueResumeJob(ctx, {
    conversationId: req.conversationId, userId: ctx.user.id, payload: { resume: { approvalId: req.id, ...resume } }, idempotencyKey: `approval:${req.id}`,
  });
};

/** One transaction for the answer and the wake-up: a run that cannot go on leaves the card open and nothing changed. */
export const answered = (ctx: Ctx, work: (tx: Ctx) => Promise<void>): Promise<void> => kickAfterCommit(() =>
  inTransaction(ctx)((q) => work({ ...ctx, deps: { ...ctx.deps, query: q, transaction: (inner) => inner(q) } })));

const answer = (ctx: Ctx, status: "APPROVED" | "REJECTED", optionId: string, req: VaultRequest): Promise<void> =>
  answered(ctx, async (tx) => {
    await claim(tx.deps.query, ctx, req, status, optionId);
    await resumeRun(tx, req, { optionId });
  });

export const cancelRequest = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId"]);
  const req = await pendingRequest(ctx, body.requestId, ["SECURE_INPUT"]);
  await answer(ctx, "REJECTED", "canceled", req);
  return data(200, { requestId: req.id, status: "canceled" }, ctx.rid);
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

const CARD_TYPES = new Map([["SECURE_INPUT", "request_secure_input"], ["SECRET_USE", "request_secret_use"]]);

export const vaultFrame = (row: Row): JsonObject => {
  const payload = jsonOf(row.tool_args);
  const kind = String(row.kind);
  const frame: JsonObject = { type: CARD_TYPES.get(kind) ?? kind, requestId: String(row.id) };
  if (kind === "SECURE_INPUT") {
    Object.assign(frame, { kind: payload.kind ?? null, label: payload.label ?? "", site: payload.site ?? null, mode: payload.mode ?? "persistent", identity: payload.identity === true });
  } else {
    Object.assign(frame, { secretRef: payload.secretRef ?? null, site: payload.site ?? null, label: payload.label ?? "" });
  }
  frame.status = "pending";
  frame.expiresAt = ts(row.expires_at);
  return frame;
};

export const listRequests = async (ctx: Ctx): Promise<Response> => {
  if (ctx.url.searchParams.get("status") !== "pending") {throw fieldError("status", "must be pending");}
  const rows = await query(ctx.deps.query,
    `SELECT id, kind, expires_at, tool_args FROM approvals WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING' AND (expires_at IS NULL OR expires_at > $3::timestamptz)
     ORDER BY created_at DESC, id LIMIT ${LIST_LIMIT}`,
    [ctx.user.id, VAULT_KINDS, ctx.now.toISOString()]);
  const items = rows.rows.map((row): JsonObject => vaultFrame(row));
  return data(200, { items }, ctx.rid);
};

// ---------------------------------------------------------------- the AI: open a card, ask about a secret, reveal

const AI_KINDS = ["SECURE_INPUT", "SECRET_USE"] as const;

const OPTIONS: Record<(typeof AI_KINDS)[number], Array<JsonObject>> = {
  SECURE_INPUT: [{ id: "done", label: "완료" }, { id: "canceled", label: "취소" }],
  SECRET_USE: [{ id: "approved", label: "허용" }, { id: "denied", label: "거부" }],
};

const OPTIONS_EN: Record<(typeof AI_KINDS)[number], Array<JsonObject>> = {
  SECURE_INPUT: [{ id: "done", label: "Done" }, { id: "canceled", label: "Cancel" }],
  SECRET_USE: [{ id: "approved", label: "Allow" }, { id: "denied", label: "Don't allow" }],
};

const CARD_TITLES: Record<(typeof AI_KINDS)[number], string> = { SECURE_INPUT: "보안 입력", SECRET_USE: "저장한 정보 사용" };

const CARD_TITLES_EN: Record<(typeof AI_KINDS)[number], string> = { SECURE_INPUT: "Secure input", SECRET_USE: "Use saved information" };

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
    if (identity) {throw fieldError("payload.identity", "identity documents are not accepted");}
    return { kind: secretKind, label: textOf(raw.label, "payload.label", 1, 100), site: siteJson(site), mode: oneOf(MODES, raw.mode ?? "persistent", "payload.mode"), identity };
  }
  forbidExtra(raw, ["secretRef"]);
  const ref = requireUuid(String(raw.secretRef ?? ""), "payload.secretRef");
  const secret = await one(ctx.deps.query, OWN_SECRET, [ref, ctx.user.id, ctx.now.toISOString()]);
  if (!secret) {throw new HttpError(404, "SECRET_NOT_FOUND", "secret not found");}
  const domain = secret.site_domain === null || secret.site_domain === undefined ? null : String(secret.site_domain);
  return { secretRef: ref, label: String(secret.label), site: domain ? { domain, name: String(secret.site_name ?? domain) } : null };
};

export const createRequest = async (ctx: Ctx): Promise<Response> => {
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
  const lang = langOf(null, ctx.user.locale);
  const options = JSON.stringify(lang === "en" ? OPTIONS_EN[kind] : OPTIONS[kind]);
  const fallback = lang === "en" ? CARD_TITLES_EN[kind] : CARD_TITLES[kind];
  const made = await one(ctx.deps.query,
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, expires_at, conversation_id, title, options, tool_args, job_id, created_at, updated_at)
     VALUES ($1, $2, $3, $1, $4, 'PENDING', $5::timestamptz, $6, $7, $8::jsonb, $9::jsonb, $10, $11::timestamptz, $11::timestamptz)
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [requestId, ctx.user.id, kind, await sha256Hex(options), expiresAt, conversationId, typeof payload.label === "string" ? payload.label : fallback, options, JSON.stringify(payload), jobId, ctx.now.toISOString()]);
  if (!made) {
    const same = await one(ctx.deps.query, "SELECT expires_at FROM approvals WHERE id = $1 AND user_id = $2", [requestId, ctx.user.id]);
    if (!same) {throw new HttpError(409, "CONFLICT", "request conflict");}
    return data(200, { requestId, expiresAt: ts(same.expires_at) }, ctx.rid);
  }
  return data(201, { requestId, expiresAt: ts(expiresAt) }, ctx.rid);
};

export const secretStatus = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const gone = { kind: null, domain: null, mode: null, exists: false };
  const ref = refRaw.toLowerCase();
  const row = /^[0-9a-f-]{36}$/.test(ref) ? await one(ctx.deps.query, OWN_SECRET, [ref, ctx.user.id, ctx.now.toISOString()]) : null;
  if (!row) {return data(200, gone, ctx.rid);}
  return data(200, { kind: String(row.kind), domain: row.site_domain === null || row.site_domain === undefined ? null : String(row.site_domain), mode: String(row.mode), exists: true }, ctx.rid);
};
