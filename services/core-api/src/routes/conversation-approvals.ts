import { requireAgentConsent } from "../agent-consent.ts";
import { carriedSend, enqueueResumeJob } from "../ai-jobs.ts";
import { VAULT_KINDS } from "../vault/guards.ts";
import { one, query } from "../db.ts";
import { HttpError, data, requireUuid, uuid5Url } from "../http.ts";
import { assertPlanAllows } from "../jobs/config.ts";
import { CODE_OFF_MESSAGE } from "../../../code-api/src/plan.ts";
import { openCodeSession } from "./code-session.ts";
import type { JsonObject } from "../json.ts";
import { codeEnabled } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { isJsonObject, forbidExtra } from "./conversation-shared.ts";
import { allowChat } from "./conversation-messages.ts";

const RESUMABLE = new Set(["TOOL_ACTION", "RESUME_GATE", "EMPLOYER_GATE", "LOOP_GUARD"]);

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
