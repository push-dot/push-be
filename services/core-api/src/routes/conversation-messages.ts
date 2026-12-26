import { requireAgentConsent } from "../agent-consent.ts";
import { QUEUED_STATUS } from "../ai-jobs.ts";
import { aheadText, waitingText } from "../reply-lang.ts";
import { scrubChatText } from "../vault/guards.ts";
import { scheduleChatJob } from "../conversations/schedule-chat-job.ts";
import { one, query } from "../db.ts";
import { HttpError, codePoints, data, requireUuid, uuid5Url } from "../http.ts";
import { checkBackpressure } from "../jobs/backpressure.ts";
import { assertPlanAllows, planTier, queueFor } from "../jobs/config.ts";
import { nextMonthlyReset } from "../jobs/credits.ts";
import { enqueueJob, enqueueReads, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import { stepTimer } from "../send-steps.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { rejectArchived } from "./document-rows.ts";
import { readObject } from "./recruiting-shared.ts";
import { isJsonObject, forbidExtra, memberOfCaller, optionalUuid } from "./conversation-shared.ts";
import { langOf } from "../reply-lang.ts";
import { errorForLog } from "../error-log.ts";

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
export const SAVED_ACCESS_MODE = "SELECT to_jsonb(s)->>'ai_access_mode' AS ai_access_mode FROM user_settings s WHERE s.user_id = $1";

function flag(value: string | undefined): boolean {
  const v = (value || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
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

/** The app shows a notice that points to the secure card. The event never carries the value. A failure here must not undo the send. */
const noteSecretInChat = async (ctx: Ctx, jobId: string, messageId: string): Promise<void> => {
  try {
    await query(ctx.deps.query, "INSERT INTO chat_events (job_id, type, payload) VALUES ($1, 'secret_in_chat', $2::jsonb)", [jobId, JSON.stringify({ messageId })]);
  } catch (error) {
    console.error(`secret in chat notice not stored: ${errorForLog(error)}`);
  }
};

/** `attachments` is what the USER row stores. Core owns that column: the AI service fills in the rest of the row and leaves it. */
export const enqueueChatMessage = async (
  ctx: Ctx,
  conversationId: string,
  rawPayload: JsonObject,
  rawText: string,
  attachments: Array<JsonObject> = [],
  steps = stepTimer(),
): Promise<Response> => {
  // A password typed into the chat never reaches the message row, the job payload or the AI (보안 입력: 채팅 값 삭제).
  const guarded = scrubChatText(rawText);
  const text = guarded.text;
  const payload: JsonObject = typeof rawPayload.text === "string" ? { ...rawPayload, text: scrubChatText(rawPayload.text).text } : rawPayload;
  const lang = payload.lang === "en" ? "en" : "ko";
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
    // No job once a deletion of the account committed after this request signed in.
    liveOwner: Boolean(ctx.deps.transaction),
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
  const lang = draft.lang;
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
