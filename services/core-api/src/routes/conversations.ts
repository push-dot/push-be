import { requireAgentConsent } from "../agent-consent.ts";
import type { Row } from "../db.ts";
import { one, query } from "../db.ts";
import { HttpError, codePoints, data, noContent, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { revisionUpdate, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject, sentByApply } from "./recruiting-shared.ts";
import { memberOfCaller, forbidExtra, optionalUuid } from "./conversation-shared.ts";

const EVIDENCE_REFS = "SELECT (a->>'id')::uuid FROM messages m, jsonb_array_elements(m.attachments) a WHERE m.user_id = $1 AND a->>'type' = 'EVIDENCE' AND a->>'id' IS NOT NULL";
const ARCHIVE_ORPHAN_EVIDENCE = "UPDATE career_evidence e SET archived = true, revision = e.revision + 1, updated_at = $3"
  + " WHERE e.user_id = $1 AND e.archived = false"
  + ` AND e.id IN (${EVIDENCE_REFS} AND m.conversation_id = $2)`
  + ` AND e.id NOT IN (${EVIDENCE_REFS} AND m.conversation_id <> $2)`;

function convDto(row: Row) {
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

const visibleConversation = (idParam: string, userParam: string): string =>
  `id = ${idParam} AND ((company_id IS NULL AND user_id = ${userParam}) OR (${memberOfCaller("company_id", userParam)}))`;

const COMPANY_APPLICATION = "SELECT a.id FROM applications a JOIN jobs j ON j.id = a.job_id JOIN job_postings p ON p.id = j.source_posting_id WHERE a.id = $1 AND p.company_id = $2 AND " + sentByApply("a");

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
  const id = ctx.rowId ?? crypto.randomUUID();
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
  const id = ctx.rowId ?? crypto.randomUUID();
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
  // One transaction: evidence of an archived chat must not stay usable, so a failed write fails the archive.
  const updated = await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    const row = await revisionUpdate(q, "conversations",
      "UPDATE conversations SET revision = revision + 1, application_id = $3, title = $4, pinned = $5, archived = " + (archived ? "true" : "false") + ", updated_at = $6 WHERE " + visibleConversation("$1", "$2") + " AND revision = $7 RETURNING id, revision, application_id, title, pinned, created_at, updated_at",
      [id, ctx.user.id, current.application_id, current.title, current.pinned === true || current.pinned === "t", now, body.expectedRevision],
      id, ctx.user.id);
    if (archived && (current.company_id !== null && current.company_id !== undefined)) {
      await query(q, "DELETE FROM conversation_attachments WHERE conversation_id = $1", [id]);
    }
    if (archived) {await query(q, ARCHIVE_ORPHAN_EVIDENCE, [ctx.user.id, id, now]);}
    return row;
  });
  return data(200, convDto(updated), ctx.rid);
}
