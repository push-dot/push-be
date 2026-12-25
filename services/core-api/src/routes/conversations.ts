import { requireAgentConsent } from "../agent-consent.ts";
import { maskResidentNumbers } from "../../../../packages/contracts/src/resident-number.ts";
import { QUEUED_STATUS, carriedSend, enqueueResumeJob } from "../ai-jobs.ts";
import { aheadText, resolveLang, waitingText } from "../reply-lang.ts";
import { VAULT_KINDS, scrubChatText } from "../vault/guards.ts";
import { scheduleChatJob } from "../conversations/schedule-chat-job.ts";
import type { Row } from "../db.ts";
import { one, query } from "../db.ts";
import { attachmentObjectKey, objectKeyOf, readFile, requireFilesBucket } from "../files.ts";
import { HttpError, codePoints, data, downloadHeaders, noContent, requireUuid, uuid5Url } from "../http.ts";
import { checkBackpressure } from "../jobs/backpressure.ts";
import { assertPlanAllows, planTier, queueFor } from "../jobs/config.ts";
import { nextMonthlyReset } from "../jobs/credits.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { CODE_OFF_MESSAGE } from "../../../code-api/src/plan.ts";
import { openCodeSession } from "./code-session.ts";
import { enqueueJob, enqueueReads, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import { stepTimer } from "../send-steps.ts";
import type { JsonObject } from "../json.ts";
import { revisionUpdate, ts } from "../page.ts";
import { codeEnabled } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { DOCUMENT_MAX_BYTES, assertCompanyStorageRoom, declaredTooLarge, isPdf } from "../upload-rules.ts";
import { langOf } from "./agenda.ts";
import { rejectArchived } from "./documents.ts";

const AI_PROVIDERS = new Set(["OPENAI", "OPENROUTER", "CLAUDE", "GEMINI", "GROK"]);
const EFFORTS = new Set(["LOW", "MEDIUM", "HIGH", "MAX"]);
const PLAN_EFFORT = new Map([
  ["PERSONAL:FREE", "LOW"],
  ["PERSONAL:PRO", "MEDIUM"],
  ["PERSONAL:ULTRA", "HIGH"],
  ["EMPLOYER:BASIC", "MEDIUM"],
  ["EMPLOYER:PRO", "HIGH"],
  ["EMPLOYER:ULTRA", "MAX"],
]);

export const effortFor = (audience: "PERSONAL" | "EMPLOYER", plan: unknown): string => {
  const tier = (plan === null || plan === undefined) ? "" : String(plan).trim().toUpperCase();
  if (audience === "EMPLOYER") {return PLAN_EFFORT.get(`EMPLOYER:${tier}`) ?? "MEDIUM";}
  return PLAN_EFFORT.get(`PERSONAL:${tier || "FREE"}`) ?? "LOW";
};
const CREDITS = new Map([["FREE", 1_800_000], ["PRO", 27_000_000], ["ULTRA", 108_000_000]]);
const INTENTS = new Set([
  "posting", "review", "interview", "general",
  "match_posting", "fit", "gaps", "experience", "boost",
  "find_postings", "deadline_postings", "applications", "calendar",
  "hub_profile", "offer_reply", "coffee_chat", "career_post",
]);
export const PERSONAL_INTENTS = new Set([
  "match_posting", "fit", "gaps", "experience", "boost",
  "find_postings", "deadline_postings", "applications", "calendar",
  "hub_profile", "offer_reply", "coffee_chat", "career_post",
]);
/** Saved and requested access modes, each mapped to the mode the worker understands. */
interface AccessModes {
  [mode: string]: string;
}

export const CANONICAL_ACCESS: AccessModes = {
  ALWAYS_ASK: "ALWAYS_ASK",
  AUTO: "AUTO",
  BYPASS: "BYPASS",
  READ_ONLY: "READ_ONLY",
  SUGGEST: "AUTO",
  CONFIRM_ACTIONS: "ALWAYS_ASK",
};
const REJECT_WAITING = "rejected AS (UPDATE approvals SET status = 'REJECTED', updated_at = now(), revision = revision + 1 WHERE conversation_id = (SELECT id FROM conv) AND status = 'PENDING' AND kind NOT IN ('RESUME_GATE', 'EMPLOYER_GATE') AND (kind = 'TOOL_ACTION' OR job_id IS NOT NULL) AND EXISTS (SELECT 1 FROM msg) RETURNING id)";
const RESUMABLE = new Set(["TOOL_ACTION", "RESUME_GATE", "EMPLOYER_GATE", "LOOP_GUARD"]);
const EVIDENCE_REFS = "SELECT (a->>'id')::uuid FROM messages m, jsonb_array_elements(m.attachments) a WHERE m.user_id = $1 AND a->>'type' = 'EVIDENCE' AND a->>'id' IS NOT NULL";
export const SAVED_ACCESS_MODE = "SELECT to_jsonb(s)->>'ai_access_mode' AS ai_access_mode FROM user_settings s WHERE s.user_id = $1";
const ARCHIVE_ORPHAN_EVIDENCE = "UPDATE career_evidence e SET archived = true, revision = e.revision + 1, updated_at = $3"
  + " WHERE e.user_id = $1 AND e.archived = false"
  + ` AND e.id IN (${EVIDENCE_REFS} AND m.conversation_id = $2)`
  + ` AND e.id NOT IN (${EVIDENCE_REFS} AND m.conversation_id <> $2)`;

function flag(value: string | undefined): boolean {
  const v = (value || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

async function readObject(request: Request): Promise<JsonObject> {
  const raw = await request.text();
  if (!raw) {throw new HttpError(400, "VALIDATION_ERROR", "request body required");}
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isJsonObject(body)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  return body;
}

export function forbidExtra(body: JsonObject, allowed: Array<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  }
}

export function convDto(row: Row) {
  return {
    id: String(row.id),
    revision: Number(row.revision),
    applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
    title: String(row.title ?? ""),
    pinned: row.pinned === true || row.pinned === "t",
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  };
}

const optionalUuid = (value: unknown, field: string): string | null => {
  if ((value === null || value === undefined)) {return null;}
  return requireUuid(String(value), field);
};

const memberOfCaller = (companyExpr: string, userParam: string): string =>
  `${companyExpr} IS NOT NULL AND ${companyExpr} = (SELECT company_id FROM company_members WHERE user_id = ${userParam})`;

const visibleConversation = (idParam: string, userParam: string): string =>
  `id = ${idParam} AND ((company_id IS NULL AND user_id = ${userParam}) OR (${memberOfCaller("company_id", userParam)}))`;

const COMPANY_APPLICATION = "SELECT a.id FROM applications a JOIN jobs j ON j.id = a.job_id JOIN job_postings p ON p.id = j.source_posting_id WHERE a.id = $1 AND p.company_id = $2";

const createEmployerConversation = async (ctx: Ctx, body: JsonObject): Promise<Response> => {
  forbidExtra(body, ["audience", "title", "postingId", "applicationId"]);
  if (typeof body.title !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  if (codePoints(body.title) > 300) {
    throw new HttpError(400, "VALIDATION_ERROR", "title must be at most 300 characters", { field: "title" });
  }
  const postingId = optionalUuid(body.postingId, "postingId");
  const applicationId = optionalUuid(body.applicationId, "applicationId");
  const member = await one(ctx.deps.query,
    "SELECT m.company_id, m.role, c.verified_at, c.plan FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1",
    [ctx.user.id]);
  if (!member || (member.verified_at === null || member.verified_at === undefined)) {
    throw new HttpError(403, "BUSINESS_NOT_VERIFIED", "company is not verified");
  }
  const companyId = String(member.company_id);
  const [posting, application] = await Promise.all([
    postingId ? one(ctx.deps.query, "SELECT id FROM job_postings WHERE id = $1 AND (status <> 'DRAFT' OR company_id = $2)", [postingId, companyId]) : null,
    applicationId ? one(ctx.deps.query, COMPANY_APPLICATION, [applicationId, companyId]) : null,
  ]);
  if ((postingId && !posting) || (applicationId && !application)) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const id = crypto.randomUUID();
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    "INSERT INTO conversations (id, user_id, revision, application_id, title, pinned, archived, created_at, updated_at, company_id, posting_id) VALUES ($1,$2,1,$3,$4,false,false,$5,$5,$6,$7)",
    [id, ctx.user.id, applicationId, body.title, now, companyId, postingId]);
  return data(201, convDto({
    id, revision: 1, application_id: applicationId, title: body.title, pinned: false, created_at: now, updated_at: now,
  }), ctx.rid);
};

export async function createConversation(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  if (body.audience === "EMPLOYER") {return createEmployerConversation(ctx, body);}
  forbidExtra(body, (body.audience === null || body.audience === undefined) ? ["applicationId", "title"] : ["applicationId", "title", "audience"]);
  await requireAgentConsent(ctx);
  if ((body.audience !== null && body.audience !== undefined) && body.audience !== "PERSONAL") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  if (typeof body.title !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  if (codePoints(body.title) > 300) {
    throw new HttpError(400, "VALIDATION_ERROR", "title must be at most 300 characters", { field: "title" });
  }
  let applicationId: string | null = null;
  if ((body.applicationId !== null && body.applicationId !== undefined)) {
    applicationId = requireUuid(String(body.applicationId), "applicationId");
    const app = await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [applicationId, ctx.user.id]);
    if (!app) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  }
  const id = crypto.randomUUID();
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    "INSERT INTO conversations (id, user_id, revision, application_id, title, pinned, archived, created_at, updated_at) VALUES ($1,$2,1,$3,$4,false,false,$5,$5)",
    [id, ctx.user.id, applicationId, body.title, now]);
  return data(201, convDto({
    id, revision: 1, application_id: applicationId, title: body.title, pinned: false, created_at: now, updated_at: now,
  }), ctx.rid);
}

export async function patchConversation(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  forbidExtra(body, ["expectedRevision", "title", "pinned"]);
  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  const current = await one(ctx.deps.query,
    "SELECT id, revision, application_id, title, pinned, archived, created_at FROM conversations WHERE " + visibleConversation("$1", "$2"),
    [id, ctx.user.id]);
  if (!current) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (Number(current.revision) !== body.expectedRevision) {
    throw new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current.revision) });
  }
  let title = String(current.title ?? "");
  if ((body.title !== null && body.title !== undefined)) {
    if (typeof body.title !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
    if (codePoints(body.title) > 300) {
      throw new HttpError(400, "VALIDATION_ERROR", "title must be at most 300 characters", { field: "title" });
    }
    title = body.title;
  }
  let pinned = current.pinned === true || current.pinned === "t";
  if ((body.pinned !== null && body.pinned !== undefined)) {
    if (typeof body.pinned !== "boolean") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
    pinned = body.pinned;
  }
  const now = ctx.now.toISOString();
  const updated = await revisionUpdate(ctx.deps.query, "conversations",
    "UPDATE conversations SET revision = revision + 1, application_id = $3, title = $4, pinned = $5, archived = $6, updated_at = $7 WHERE " + visibleConversation("$1", "$2") + " AND revision = $8 RETURNING id, revision, application_id, title, pinned, created_at, updated_at",
    [id, ctx.user.id, current.application_id, title, pinned, current.archived === true || current.archived === "t", now, body.expectedRevision],
    id, ctx.user.id);
  return data(200, convDto(updated), ctx.rid);
}

const DELETE_OWNED = "WITH owned AS (SELECT id FROM conversations WHERE id = $1 AND user_id = $2), "
  + "dropped_jobs AS (DELETE FROM chat_jobs WHERE conversation_id IN (SELECT id FROM owned)), "
  + "dropped_messages AS (DELETE FROM messages WHERE conversation_id IN (SELECT id FROM owned)) "
  + "DELETE FROM conversations WHERE id IN (SELECT id FROM owned) RETURNING id";

const DELETE_COMPANY = "WITH owned AS (SELECT id FROM conversations WHERE id = $1 AND company_id IS NOT NULL), "
  + "dropped_jobs AS (DELETE FROM chat_jobs WHERE conversation_id IN (SELECT id FROM owned)), "
  + "dropped_messages AS (DELETE FROM messages WHERE conversation_id IN (SELECT id FROM owned)) "
  + "DELETE FROM conversations WHERE id IN (SELECT id FROM owned) RETURNING id";

export async function deleteConversation(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query, "SELECT user_id, company_id FROM conversations WHERE id = $1", [id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if ((row.company_id !== null && row.company_id !== undefined)) {
    const member = await one(ctx.deps.query,
      "SELECT role FROM company_members WHERE user_id = $1 AND company_id = $2",
      [ctx.user.id, row.company_id]);
    if (!member || String(member.role) !== "ADMIN") {throw new HttpError(403, "FORBIDDEN", "admin required");}
    const gone = await one(ctx.deps.query, DELETE_COMPANY, [id]);
    if (!gone) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    return noContent(ctx.rid);
  }
  const gone = await one(ctx.deps.query, DELETE_OWNED, [id, ctx.user.id]);
  if (!gone) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return noContent(ctx.rid);
}

export async function archiveConversation(ctx: Ctx, idRaw: string, archived = true): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  forbidExtra(body, ["expectedRevision"]);
  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  const current = await one(ctx.deps.query,
    "SELECT id, revision, application_id, title, pinned, created_at, company_id FROM conversations WHERE " + visibleConversation("$1", "$2"),
    [id, ctx.user.id]);
  if (!current) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (Number(current.revision) !== body.expectedRevision) {
    throw new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current.revision) });
  }
  const now = ctx.now.toISOString();
  const updated = await revisionUpdate(ctx.deps.query, "conversations",
    "UPDATE conversations SET revision = revision + 1, application_id = $3, title = $4, pinned = $5, archived = " + (archived ? "true" : "false") + ", updated_at = $6 WHERE " + visibleConversation("$1", "$2") + " AND revision = $7 RETURNING id, revision, application_id, title, pinned, created_at, updated_at",
    [id, ctx.user.id, current.application_id, current.title, current.pinned === true || current.pinned === "t", now, body.expectedRevision],
    id, ctx.user.id);
  if (archived && (current.company_id !== null && current.company_id !== undefined)) {
    await query(ctx.deps.query, "DELETE FROM conversation_attachments WHERE conversation_id = $1", [id]);
  }
  if (archived) {
    try {
      await query(ctx.deps.query, ARCHIVE_ORPHAN_EVIDENCE, [ctx.user.id, id, now]);
    } catch {
      // A conflicting evidence write does not fail the archive.
    }
  }
  return data(200, convDto(updated), ctx.rid);
}

export function aiDto(raw: unknown): JsonObject | null {
  if ((raw === null || raw === undefined)) {return null;}
  if (!isJsonObject(raw)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  const ai = raw;
  forbidExtra(ai, ["provider", "model", "effort", "ultraResume", "webSearch", "models"]);
  if (typeof ai.provider !== "string" || typeof ai.model !== "string") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  if (!AI_PROVIDERS.has(ai.provider)) {throw new HttpError(400, "VALIDATION_ERROR", "unsupported provider", { field: "ai.provider" });}
  if (!ai.model) {throw new HttpError(400, "VALIDATION_ERROR", "model is required", { field: "ai.model" });}
  if ((ai.effort !== null && ai.effort !== undefined) && (typeof ai.effort !== "string" || !EFFORTS.has(ai.effort))) {
    throw new HttpError(400, "VALIDATION_ERROR", "unsupported effort", { field: "ai.effort" });
  }
  return {
    provider: ai.provider,
    model: ai.model,
    effort: "LOW",
    ultraResume: ai.ultraResume === true,
    webSearch: ai.webSearch === true,
    models: isJsonObject(ai.models) ? ai.models : {},
  };
}

export async function allowChat(ctx: Ctx, ai: JsonObject | null): Promise<void> {
  if (!ai) {return;}
  const start = new Date(Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth(), 1)).toISOString();
  const [user, spent] = await Promise.all([
    one(ctx.deps.query, "SELECT plan FROM users WHERE id = $1", [ctx.user.id]),
    one(ctx.deps.query,
      "SELECT COALESCE(SUM(cost_micro_credits), 0) AS spent FROM ai_usage WHERE user_id = $1 AND managed AND created_at >= $2 AND status IN ('SETTLED', 'RESERVED')",
      [ctx.user.id, start]),
  ]);
  if (!user) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (ai.ultraResume === true && String(user.plan) !== "ULTRA") {
    throw new HttpError(403, "FEATURE_DISABLED", "ultraResume requires the ULTRA plan");
  }
  const raw = (user.plan === null || user.plan === undefined) ? "" : String(user.plan).trim();
  const plan = raw === "" ? "FREE" : raw;
  if (Number(spent?.spent || 0) >= (CREDITS.get(plan) ?? 0)) {
    throw new HttpError(403, "FEATURE_DISABLED", "monthly managed AI usage limit reached for plan " + plan, {
      resetAt: nextMonthlyReset(ctx.now),
    });
  }
  if (!flag(ctx.env.MANAGED_AI)) {
    throw new HttpError(503, "NOT_CONFIGURED", "managed AI is not configured");
  }
}

export { scheduleChatJob };

/** The app shows a notice that points to the secure card. The event never carries the value. A failure here must not undo the send. */
const noteSecretInChat = async (ctx: Ctx, jobId: string, messageId: string): Promise<void> => {
  try {
    await query(ctx.deps.query, "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'secret_in_chat', $2::jsonb)", [jobId, JSON.stringify({ messageId })]);
  } catch {
    // The text is already scrubbed; only the notice is lost.
  }
};

/** `attachments` is what the USER row stores. Core owns that column: the AI service fills in the rest of the row and leaves it. */
export const enqueueChatMessage = async (
  ctx: Ctx,
  conversationId: string,
  rawPayload: JsonObject,
  rawText: string,
  attachments: Array<JsonObject> = [],
  liveOwner = false,
  steps = stepTimer(),
): Promise<Response> => {
  // A password typed into the chat never reaches the message row, the job payload or the AI (보안 입력: 채팅 값 삭제).
  const guarded = scrubChatText(rawText);
  const text = guarded.text;
  const payload: JsonObject = typeof rawPayload.text === "string" ? { ...rawPayload, text: scrubChatText(rawPayload.text).text } : rawPayload;
  const lang = resolveLang(text, payload.lang);
  const owned = await one(ctx.deps.query,
    "SELECT c.id, c.company_id, co.plan AS company_plan, u.plan AS user_plan FROM conversations c LEFT JOIN companies co ON co.id = c.company_id LEFT JOIN users u ON u.id = $2 WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (" + memberOfCaller("c.company_id", "$2") + "))",
    [conversationId, ctx.user.id]);
  if (!owned) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const companyId = (owned.company_id === null || owned.company_id === undefined) ? undefined : String(owned.company_id);
  const plan = planTier(companyId ? owned.company_plan : owned.user_plan);
  const type = companyId ? "employer_ai" : "chat";
  const audience = companyId ? "EMPLOYER" : "PERSONAL";
  const queue = queueFor(type, plan, audience);
  const headerKey = (ctx.request.headers.get("idempotency-key") || "").trim();
  const [pressure, reads] = await Promise.all([
    steps.time("depth", checkBackpressure(ctx.deps.query, queue, plan, { userId: ctx.user.id, companyId })),
    enqueueReads(ctx.deps.query, ctx.user.id, headerKey || undefined, type),
  ]);
  // O-76: over the depth gate a turn is not rejected and not held back either: it stands on the stream in its
  // order, the next free place takes it, and the queued status shows `ahead`.
  const { jobId, existed } = await steps.time("reserve", enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type,
    userId: ctx.user.id,
    companyId,
    plan,
    payload,
    idempotencyKey: headerKey || undefined,
    conversationId,
    liveOwner,
    reads,
  }, ctx.deps.transaction));
  if (existed) {
    const existing = await one(ctx.deps.query,
      "SELECT conversation_id, payload->>'text' AS text FROM ai_jobs WHERE user_id = $1 AND idempotency_key = $2",
      [ctx.user.id, headerKey]);
    if (existing) {
      const sameChat = existing.conversation_id !== null && existing.conversation_id !== undefined
        && String(existing.conversation_id) === conversationId;
      const sameText = existing.text !== null && existing.text !== undefined && String(existing.text) === text;
      if (!sameChat || !sameText) {
        throw new HttpError(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict");
      }
    }
  }
  const messageId = await uuid5Url("push:chat:" + jobId + ":user");
  const inserted = await steps.time("message", one(ctx.deps.query,
    "WITH conv AS (SELECT id FROM conversations WHERE id = $2 AND ((company_id IS NULL AND user_id = $1) OR (" + memberOfCaller("company_id", "$1") + "))), "
    + "msg AS (INSERT INTO messages (id, user_id, conversation_id, role, text, attachments, operation_id, created_at) SELECT $4, $1, conv.id, 'USER', $5, $6::jsonb, NULL, now() FROM conv ON CONFLICT (id) DO NOTHING RETURNING id), "
    + REJECT_WAITING + ", ev AS (INSERT INTO chat_events (job_id, type, payload) SELECT j.id, 'status', " + QUEUED_STATUS("$7", "$8::boolean") + " FROM ai_jobs j WHERE j.id = $3 AND EXISTS (SELECT 1 FROM msg) RETURNING job_id) SELECT conv.id FROM conv",
    [ctx.user.id, conversationId, jobId, messageId, text, JSON.stringify(attachments), lang, !pressure.ok]));
  if (!inserted) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (guarded.found) {await noteSecretInChat(ctx, jobId, messageId);}
  const kick = withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher(queue), ctx.traceId ?? ctx.rid);
  if (ctx.deps.waitUntil) {ctx.deps.waitUntil(kick);}
  else {await kick;}
  steps.log(jobId);
  const now = ts(ctx.now);
  return data(202, {
    id: jobId,
    type: "CHAT_MESSAGE",
    applicationId: null,
    status: "QUEUED",
    progress: pressure.ok ? null : {
      phase: "queued",
      ahead: pressure.ahead,
      text: aheadText(lang, pressure.ahead),
    },
    result: { kind: "CHAT_MESSAGE", value: { jobId } },
    error: null,
    inputRequest: null,
    userMessage: { id: messageId, text, masked: guarded.found },
    createdAt: now,
    updatedAt: now,
  }, ctx.rid);
};

export async function postMessage(ctx: Ctx, idRaw: string): Promise<Response> {
  const conversationId = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  forbidExtra(body, ["text", "context", "ai", "accessMode", "intent", "applicationId"]);
  if (typeof body.text !== "string" || codePoints(body.text) < 1 || codePoints(body.text) > 20_000) {
    throw new HttpError(400, "VALIDATION_ERROR", "text must be 1-20000 characters", { field: "text" });
  }
  const access = typeof body.accessMode === "string" ? body.accessMode : "";
  if (access && !CANONICAL_ACCESS[access]) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be ALWAYS_ASK, AUTO, BYPASS, READ_ONLY, SUGGEST, or CONFIRM_ACTIONS", { field: "accessMode" });
  }
  let context: JsonObject = {};
  const rawContext = body.context;
  if ((rawContext !== null && rawContext !== undefined)) {
    if (!isJsonObject(rawContext)) {
      throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
    }
    const c = rawContext;
    forbidExtra(c, ["documentId", "versionId", "evidenceIds"]);
    const evidence: Array<string> = [];
    if ((c.evidenceIds !== null && c.evidenceIds !== undefined)) {
      if (!Array.isArray(c.evidenceIds)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
      for (const item of c.evidenceIds) {evidence.push(requireUuid(String(item), "evidenceIds"));}
    }
    context = {
      documentId: (c.documentId === null || c.documentId === undefined) ? null : requireUuid(String(c.documentId), "documentId"),
      versionId: (c.versionId === null || c.versionId === undefined) ? null : requireUuid(String(c.versionId), "versionId"),
      evidenceIds: evidence,
    };
  }
  const ai = aiDto(body.ai);
  let intent: string | null = null;
  if ((body.intent !== null && body.intent !== undefined)) {
    if (typeof body.intent !== "string" || !INTENTS.has(body.intent)) {
      throw new HttpError(400, "VALIDATION_ERROR", "unsupported intent", { field: "intent" });
    }
    intent = body.intent;
  }
  const messageApplicationId = optionalUuid(body.applicationId, "applicationId");
  const contextDocumentId = (context.documentId === null || context.documentId === undefined) ? null : String(context.documentId);
  const [saved, owned, contextDocument] = await Promise.all([
    access ? null : one(ctx.deps.query, SAVED_ACCESS_MODE, [ctx.user.id]),
    one(ctx.deps.query,
      "SELECT c.company_id, co.plan, co.verified_at FROM conversations c LEFT JOIN companies co ON co.id = c.company_id WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (" + memberOfCaller("c.company_id", "$2") + "))",
      [conversationId, ctx.user.id]),
    (contextDocumentId === null || contextDocumentId === undefined) ? null : one(ctx.deps.query, "SELECT status FROM documents WHERE id = $1 AND user_id = $2", [contextDocumentId, ctx.user.id]),
  ]);
  if (!owned) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  // The worker reads context.documentId into the prompt; only the caller's live documents may go there.
  if ((contextDocumentId !== null && contextDocumentId !== undefined) && !contextDocument) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  rejectArchived(contextDocument);
  await requireAgentConsent(ctx, { ownFiles: owned.company_id === null || owned.company_id === undefined });
  await allowChat(ctx, ai);
  const canonical = access ? CANONICAL_ACCESS[access] : CANONICAL_ACCESS[String(saved?.ai_access_mode ?? "")] ?? "AUTO";
  if (ai && owned && (owned.company_id !== null && owned.company_id !== undefined)) {ai.effort = effortFor("EMPLOYER", owned.plan);}
  else if (ai) {ai.effort = effortFor("PERSONAL", ctx.user.plan);}
  if ((owned.company_id !== null && owned.company_id !== undefined)) {
    if ((intent !== null && intent !== undefined) && PERSONAL_INTENTS.has(intent)) {
      throw new HttpError(400, "VALIDATION_ERROR", "unsupported intent", { field: "intent" });
    }
    if ((owned.verified_at === null || owned.verified_at === undefined)) {throw new HttpError(403, "BUSINESS_NOT_VERIFIED", "company is not verified");}
    if (intent === "interview") {assertPlanAllows(owned.plan, "employer_interview");}
  }
  const draft = {
    text: body.text, context, ai, accessMode: canonical, access_mode: canonical, intent, applicationId: messageApplicationId,
    lang: langOf(ctx.request.headers.get("accept-language"), ctx.user.locale),
  };
  // The redis path scrubs inside enqueueChatMessage.
  if ((ctx.env.QUEUE_BACKEND || "").trim().toLowerCase() === "redis") {
    return enqueueChatMessage(ctx, conversationId, draft, body.text);
  }
  const guarded = scrubChatText(body.text);
  const text = guarded.text;
  const lang = resolveLang(text, draft.lang);
  const payload = { ...draft, text };
  const jobId = crypto.randomUUID();
  const messageId = await uuid5Url("push:chat:" + jobId + ":user");
  const inserted = await one(ctx.deps.query,
    "WITH conv AS (SELECT id FROM conversations WHERE id = $2 AND ((company_id IS NULL AND user_id = $1) OR (" + memberOfCaller("company_id", "$1") + "))), "
    + "job AS (INSERT INTO chat_jobs (id, user_id, conversation_id, payload) SELECT $3, $1, conv.id, $4::jsonb FROM conv RETURNING id), "
    + "msg AS (INSERT INTO messages (id, user_id, conversation_id, role, text, attachments, operation_id, created_at) SELECT $6, $1, conv.id, 'USER', $7, '[]'::jsonb, NULL, now() FROM conv ON CONFLICT (id) DO NOTHING RETURNING id), "
    + REJECT_WAITING + ", ev AS (INSERT INTO chat_events (job_id, type, payload) SELECT job.id, 'status', $5::jsonb FROM job RETURNING job_id) SELECT job.id FROM job JOIN ev ON ev.job_id = job.id LEFT JOIN msg ON true",
    [ctx.user.id, conversationId, jobId, JSON.stringify(payload), JSON.stringify({ text: waitingText(lang) }), messageId, guarded.text]);
  if (!inserted) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (guarded.found) {await noteSecretInChat(ctx, jobId, messageId);}
  await scheduleChatJob(ctx, jobId, (owned.company_id === null || owned.company_id === undefined) ? undefined : String(owned.company_id));
  const now = ts(ctx.now);
  return data(202, {
    id: jobId,
    type: "CHAT_MESSAGE",
    applicationId: null,
    status: "QUEUED",
    progress: null,
    result: { kind: "CHAT_MESSAGE", value: { jobId } },
    error: null,
    inputRequest: null,
    userMessage: { id: messageId, text, masked: guarded.found },
    createdAt: now,
    updatedAt: now,
  }, ctx.rid);
}

export const postAttachment = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const conversationId = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    "SELECT c.id, c.company_id, co.plan, co.verified_at FROM conversations c JOIN company_members m ON m.company_id = c.company_id AND m.user_id = $2 JOIN companies co ON co.id = c.company_id WHERE c.id = $1",
    [conversationId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if ((row.verified_at === null || row.verified_at === undefined)) {
    throw new HttpError(403, "BUSINESS_NOT_VERIFIED", "company is not verified");
  }
  assertPlanAllows(row.plan, "pdf_attachment");
  if (declaredTooLarge(ctx.request, DOCUMENT_MAX_BYTES)) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "file must be at most 20 MiB", { field: "file" });
  }
  const form = await ctx.request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    throw new HttpError(400, "VALIDATION_ERROR", "file is required", { field: "file" });
  }
  if (file.size > DOCUMENT_MAX_BYTES) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "file must be at most 20 MiB", { field: "file" });
  }
  const content = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(content)) {
    throw new HttpError(400, "VALIDATION_ERROR", "only pdf files are accepted", { field: "file" });
  }
  const mime = "application/pdf";
  await assertCompanyStorageRoom(ctx.deps.query, String(row.company_id), content.byteLength);
  const id = crypto.randomUUID();
  const bucket = requireFilesBucket(ctx.env.FILES);
  const key = attachmentObjectKey(conversationId, id);
  await bucket.put(key, content, { httpMetadata: { contentType: mime } });
  try {
    await query(ctx.deps.query,
      "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key, size, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, conversationId, String(row.company_id), maskResidentNumbers(file.name), mime, key, content.byteLength, ctx.user.id]);
    await enqueueIngest(ctx, { attachmentId: id });
  } catch (error) {
    await query(ctx.deps.query, "DELETE FROM conversation_attachments WHERE id = $1", [id]).catch(() => undefined);
    await bucket.delete(key).catch(() => undefined);
    throw error;
  }
  return data(201, { id, fileName: file.name, mimeType: mime, size: content.byteLength }, ctx.rid);
};

const cardOptionIds = (raw: unknown): Array<string> => {
  const list: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!Array.isArray(list)) {return [];}
  return list.map((item: unknown) => (isJsonObject(item) ? String(item.id ?? "") : ""));
};

const selectedOptions = (body: JsonObject, allowed: Array<string>) => {
  const single = typeof body.optionId === "string" ? body.optionId : "";
  if (body.optionIds !== undefined) {
    const raw = body.optionIds;
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((id) => typeof id !== "string" || !id)) {
      throw new HttpError(400, "VALIDATION_ERROR", "optionIds is required", { field: "optionIds" });
    }
    const optionIds = raw.filter((id): id is string => typeof id === "string");
    if (optionIds.some((id) => !allowed.includes(id))) {
      throw new HttpError(400, "VALIDATION_ERROR", "unknown option", { field: "optionIds" });
    }
    if (single && !optionIds.includes(single)) {
      throw new HttpError(400, "VALIDATION_ERROR", "unknown option", { field: "optionId" });
    }
    return { optionId: single || optionIds[0], optionIds };
  }
  if (!single) {throw new HttpError(400, "VALIDATION_ERROR", "optionId is required", { field: "optionId" });}
  if (!allowed.includes(single)) {throw new HttpError(400, "VALIDATION_ERROR", "unknown option", { field: "optionId" });}
  return { optionId: single };
};

// A refused forget_memory card drops the hash at once; the AI sweep that would do it runs hourly.
const DROP_REFUSED_HASH = "tool_args = CASE WHEN tool_name = 'forget_memory' AND jsonb_typeof(tool_args) = 'object' THEN tool_args - 'memory_hash' ELSE tool_args END";

export const resolveApproval = async (ctx: Ctx, idRaw: string, approvalRaw: string): Promise<Response> => {
  const conversationId = requireUuid(idRaw, "id");
  const approvalId = requireUuid(approvalRaw, "approvalId");
  const body = await readObject(ctx.request);
  forbidExtra(body, ["optionId", "optionIds"]);
  const row = await one(ctx.deps.query,
    `SELECT id, status, kind, options, job_id, expires_at, tool_args FROM approvals WHERE id = $1 AND conversation_id = $2 AND ((user_id = $3 AND NOT EXISTS (SELECT 1 FROM conversations owned WHERE owned.id = approvals.conversation_id AND owned.company_id IS NOT NULL)) OR EXISTS (
       SELECT 1 FROM company_members m JOIN conversations owned ON owned.company_id = m.company_id
       WHERE owned.id = approvals.conversation_id AND m.user_id = $3))`,
    [approvalId, conversationId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const picked = selectedOptions(body, cardOptionIds(row.options));
  const optionId = picked.optionId;
  const expired = row.status === "EXPIRED"
    || (row.status === "PENDING" && (row.expires_at !== null && row.expires_at !== undefined) && Date.parse(String(row.expires_at)) <= ctx.now.getTime());
  // 닫기 on an expired card answers reject. It closes the card and resumes nothing.
  if (expired && optionId === "reject") {
    const closed = await one(ctx.deps.query,
      `UPDATE approvals SET status = 'REJECTED', option_id = $2, decided_at = now(), decided_by = $3, updated_at = now(), revision = revision + 1, ${DROP_REFUSED_HASH} WHERE id = $1 AND status IN ('PENDING', 'EXPIRED') RETURNING id`,
      [approvalId, optionId, ctx.user.id]);
    if (!closed) {throw new HttpError(409, "APPROVAL_ALREADY_RESOLVED", "approval already resolved");}
    return data(200, { id: approvalId, status: "REJECTED", optionId }, ctx.rid);
  }
  if (expired) {
    await query(ctx.deps.query, "UPDATE approvals SET status = 'EXPIRED', updated_at = now() WHERE id = $1 AND status = 'PENDING'", [approvalId]);
    throw new HttpError(410, "APPROVAL_EXPIRED", "approval expired");
  }
  if (row.status !== "PENDING") {throw new HttpError(409, "APPROVAL_ALREADY_RESOLVED", "approval already resolved");}
  // Checked before the card is spent so a FREE user can still answer it later.
  if (optionId === "start_code") {
    if (!codeEnabled(ctx)) {throw new HttpError(403, "CODE_UNAVAILABLE", CODE_OFF_MESSAGE);}
    assertPlanAllows(ctx.user.plan, "code_session");
    await requireAgentConsent(ctx, { ownFiles: false });
  }
  const kind = String(row.kind ?? "");
  // A vault card is answered through /api/v1/vault: its answer carries or checks what the generic route cannot.
  if (VAULT_KINDS.includes(kind)) {throw new HttpError(400, "VALIDATION_ERROR", "answer this card through the vault", { field: "optionId" });}
  // "네" on an offered check starts an answer, so it gets a typed message's checks while the card is still open.
  const startsCheck = kind === "CHECK_OFFER" && optionId === "yes";
  if (startsCheck) {
    await requireAgentConsent(ctx);
    const { ai } = await carriedSend(ctx, conversationId, ctx.user.id);
    await allowChat(ctx, isJsonObject(ai) ? ai : null);
  }
  const status = kind === "TOOL_ACTION" && optionId === "reject" ? "REJECTED" : "APPROVED";
  const updated = await one(ctx.deps.query,
    `UPDATE approvals SET status = $1, option_id = $2, decided_at = now(), decided_by = $4, updated_at = now(), revision = revision + 1${status === "REJECTED" ? `, ${DROP_REFUSED_HASH}` : ""} WHERE id = $3 AND status = 'PENDING' RETURNING id`,
    [status, optionId, approvalId, ctx.user.id]);
  if (!updated) {throw new HttpError(409, "APPROVAL_ALREADY_RESOLVED", "approval already resolved");}
  const result = { id: approvalId, status, optionId, ...(picked.optionIds ? { optionIds: picked.optionIds } : undefined) };
  // The Code session is the continuation. The bot job is not resumed.
  if (optionId === "start_code") {
    try {
      const codeSession = await openCodeSession(ctx, conversationId, approvalId);
      return data(200, { ...result, codeSession }, ctx.rid);
    } catch (error) {
      await query(ctx.deps.query,
        "UPDATE approvals SET status = 'PENDING', option_id = NULL, decided_at = NULL, decided_by = NULL, updated_at = now() WHERE id = $1 AND status = $2",
        [approvalId, status]);
      throw error;
    }
  }
  // The evidence draft is answered here, not by a resumed AI run: add keeps it, skip deletes it,
  // and edit leaves it PENDING for the app's evidence editor.
  if (kind === "EVIDENCE_DRAFT") {
    const raw: unknown = typeof row.tool_args === "string" ? JSON.parse(row.tool_args) : row.tool_args;
    const args = isJsonObject(raw) ? raw : {};
    const evidenceId = typeof args.evidenceId === "string" ? args.evidenceId : "";
    if (evidenceId && optionId === "add") {
      await query(ctx.deps.query,
        "UPDATE career_evidence SET verification_status = 'USER_PROVIDED', updated_at = now() WHERE id = $1 AND user_id = $2",
        [evidenceId, ctx.user.id]);
      try {
        const jobId = await enqueueResumeJob(ctx, {
          conversationId, userId: ctx.user.id,
          payload: { resume: { approvalId, optionId: "add" } },
          idempotencyKey: `approval:${approvalId}`,
        });
        return data(202, { ...result, jobId }, ctx.rid);
      } catch (error) {
        await query(ctx.deps.query,
          "UPDATE approvals SET status = 'PENDING', option_id = NULL, decided_at = NULL, decided_by = NULL, updated_at = now() WHERE id = $1 AND status = $2",
          [approvalId, status]);
        throw error;
      }
    } else if (evidenceId && optionId === "skip") {
      await query(ctx.deps.query,
        "DELETE FROM career_evidence WHERE id = $1 AND user_id = $2 AND verification_status = 'PENDING'",
        [evidenceId, ctx.user.id]);
    }
    return data(200, result, ctx.rid);
  }
  const resumes = startsCheck || RESUMABLE.has(kind) || (row.job_id !== null && row.job_id !== undefined);
  if (!resumes) {return data(200, result, ctx.rid);}
  const resume: JsonObject = { approvalId, optionId };
  if (picked.optionIds) {resume.optionIds = picked.optionIds;}
  try {
    const jobId = await enqueueResumeJob(ctx, {
      conversationId, userId: ctx.user.id, payload: { resume }, idempotencyKey: `approval:${approvalId}`,
    });
    return data(202, { ...result, jobId }, ctx.rid);
  } catch (error) {
    await query(ctx.deps.query,
      "UPDATE approvals SET status = 'PENDING', option_id = NULL, decided_at = NULL, decided_by = NULL, updated_at = now() WHERE id = $1 AND status = $2",
      [approvalId, status]);
    throw error;
  }
};

const APPROVAL_PATH = /^\/api\/v1\/(?:conversations|bots)\/[^/]+\/approvals\/([^/]+)$/;

export const withApprovalAnswerKey = async (ctx: Ctx, path: string): Promise<Ctx> => {
  const approval = path.match(APPROVAL_PATH);
  if (!approval || ctx.request.headers.has("idempotency-key")) {return ctx;}
  let mark = "";
  try {
    const body: unknown = JSON.parse(await ctx.request.clone().text());
    if (!isJsonObject(body)) {return ctx;}
    if (Array.isArray(body.optionIds) && body.optionIds.length > 0) {
      mark = body.optionIds.filter((id): id is string => typeof id === "string").join(",");
    }
    if (!mark && typeof body.optionId === "string") {mark = body.optionId;}
  } catch {
    return ctx;
  }
  if (!mark) {return ctx;}
  const headers = new Headers(ctx.request.headers);
  headers.set("idempotency-key", await uuid5Url(`push:approval-answer:${approval[1]}:${mark}`));
  return { ...ctx, request: new Request(ctx.request, { headers }) };
};

const artifactName = (raw: string): string => {
  let name: string;
  try { name = decodeURIComponent(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid artifact name"); }
  if (!name || name.startsWith(".") || /[/\\\0]/.test(name) || name.includes("..")) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid artifact name");
  }
  return name;
};

const ARTIFACT_SQL = "SELECT object_key, body FROM workspace_files"
  + " WHERE conversation_id = $1 AND name = $3 AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR ("
  + memberOfCaller("c.company_id", "$2") + ")))";

/** GET /conversations/:id/artifacts/:name — bytes of one harness artifact from workspace_files. */
export const getArtifact = async (ctx: Ctx, idRaw: string, nameRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const name = artifactName(nameRaw);
  const row = await one(ctx.deps.query, ARTIFACT_SQL, [id, ctx.user.id, name]);
  const key = objectKeyOf(row?.object_key);
  const stored = key ? await readFile(ctx.env.FILES, key) : null;
  const bytes = stored ?? (typeof row?.body === "string" ? new TextEncoder().encode(row.body) : null);
  if (!bytes) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { ...downloadHeaders(name), "x-request-id": ctx.rid },
  });
};
