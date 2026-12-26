import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, fieldError, hashJson, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { rejectArchived } from "./document-rows.ts";
import { uuids, loadApp, conflict, TERMINAL, transition, afterApplied, oneLoose, EVENT_COLS, failedUpdate } from "./applications-shared.ts";
import type { Row } from "./applications-shared.ts";

const MANUAL = "MANUAL_RECORD";
const ADAPTER = "ADAPTER";
const DRAFT_COLS = "id, user_id, application_id, application_revision, mode, adapter, document_version_ids, confirmed_submitted, payload_hash, created_at";
const SUB_COLS = "id, user_id, application_id, mode, adapter, status, document_version_ids, approval_id, receipt_url, error_code, created_at, updated_at";
const approvalRequired = (message: string): HttpError => new HttpError(409, "APPROVAL_REQUIRED", message);
const approvalStale = (message: string): HttpError => new HttpError(409, "APPROVAL_STALE", message);

const draftDto = (row: Row) => ({
  id: String(row.id),
  applicationId: String(row.application_id),
  applicationRevision: Number(row.application_revision),
  mode: String(row.mode),
  adapter: (row.adapter === null || row.adapter === undefined) ? null : String(row.adapter),
  documentVersionIds: uuids(row.document_version_ids),
  confirmedSubmitted: Boolean(row.confirmed_submitted),
  payloadHash: String(row.payload_hash),
  createdAt: ts(row.created_at),
});

const submissionDto = (row: Row) => ({
  id: String(row.id),
  applicationId: String(row.application_id),
  mode: String(row.mode),
  adapter: (row.adapter === null || row.adapter === undefined) ? null : String(row.adapter),
  status: String(row.status),
  documentVersionIds: uuids(row.document_version_ids),
  approvalId: (row.approval_id === null || row.approval_id === undefined) ? null : String(row.approval_id),
  receiptUrl: (row.receipt_url === null || row.receipt_url === undefined) ? null : String(row.receipt_url),
  errorCode: (row.error_code === null || row.error_code === undefined) ? null : String(row.error_code),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});

export const createSubmissionDraft = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const appId = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    mode: { kind: "str", required: true },
    adapter: { kind: "str", nullable: true },
    documentVersionIds: { kind: "uuid[]" },
    confirmedSubmitted: { kind: "bool" },
  });
  const app = await loadApp(ctx, appId);
  if (Number(app.revision) !== values.expectedRevision) {throw conflict(app.revision);}
  const mode = String(values.mode);
  const adapter = (values.adapter === null || values.adapter === undefined) ? null : String(values.adapter);
  if (mode !== MANUAL && mode !== ADAPTER) {throw fieldError("mode", "must be MANUAL_RECORD or ADAPTER");}
  if (mode === ADAPTER) {throw new HttpError(403, "FEATURE_DISABLED", "adapter submission is not enabled for this site");}
  if (adapter !== null) {throw fieldError("adapter", "adapter is only valid with ADAPTER mode");}
  const versionIds = uuids(values.documentVersionIds);
  if (!versionIds.length) {throw fieldError("documentVersionIds", "at least one document version is required");}
  const loaded = await query(ctx.deps.query,
    "SELECT v.id, v.application_id, d.finalized_version_id, d.status FROM document_versions v LEFT JOIN documents d ON d.id = v.document_id AND d.user_id = v.user_id WHERE v.user_id = $1 AND v.id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)",
    [ctx.user.id, JSON.stringify(versionIds)]);
  const versions = new Map(loaded.rows.map((row) => [String(row.id), row]));
  for (const vid of versionIds) {
    const version = versions.get(vid);
    if (!version) {throw fieldError("documentVersionIds", "version " + vid + " not found");}
    if (String(version.application_id) !== appId) {throw fieldError("documentVersionIds", "version " + vid + " belongs to another application");}
    rejectArchived(version);
    if ((version.finalized_version_id === null || version.finalized_version_id === undefined) || String(version.finalized_version_id) !== vid) {
      throw new HttpError(422, "DOCUMENT_NOT_FINALIZED", "document version " + vid + " is not finalized");
    }
  }
  const revision = Number(app.revision);
  const row = {
    id: ctx.rowId ?? crypto.randomUUID(), application_id: appId, application_revision: revision, mode, adapter,
    document_version_ids: versionIds, confirmed_submitted: values.confirmedSubmitted === true,
    payload_hash: await hashJson({ applicationId: appId, applicationRevision: revision, mode, adapter, documentVersionIds: versionIds }),
    created_at: ts(ctx.now),
  };
  await query(ctx.deps.query,
    `INSERT INTO submission_drafts (${DRAFT_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
    [row.id, ctx.user.id, appId, revision, mode, adapter, JSON.stringify(versionIds), row.confirmed_submitted, row.payload_hash, row.created_at]);
  return data(201, draftDto(row), ctx.rid);
};

export const submitApplication = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const appId = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    draftId: { kind: "uuid", required: true },
    approvalId: { kind: "uuid", required: true },
  });
  const expected = Number(values.expectedRevision);
  const approvalId = String(values.approvalId);
  const app = await loadApp(ctx, appId);
  if (Number(app.revision) !== expected) {throw conflict(app.revision);}
  const draft = await one(ctx.deps.query, `SELECT ${DRAFT_COLS} FROM submission_drafts WHERE id = $1 AND user_id = $2`, [values.draftId, ctx.user.id]);
  if (!draft) {throw fieldError("draftId", "draft not found");}
  if (String(draft.application_id) !== appId) {throw fieldError("draftId", "draft belongs to another application");}
  if (Number(draft.application_revision) !== Number(app.revision)) {
    throw approvalStale("application changed since the draft was created; create a new draft and approval");
  }
  const approval = await one(ctx.deps.query,
    "SELECT revision, kind, application_id, target_id, payload_hash, status, expires_at FROM approvals WHERE id = $1 AND user_id = $2",
    [approvalId, ctx.user.id]);
  if (!approval) {throw approvalRequired("approval not found");}
  if (approval.kind !== "APPLICATION_SUBMIT" || String(approval.application_id) !== appId || String(approval.target_id) !== String(draft.id)) {
    throw approvalRequired("approval does not cover this target");
  }
  if ((approval.expires_at !== null && approval.expires_at !== undefined) && ctx.now.getTime() > Date.parse(String(ts(approval.expires_at)))) {throw approvalRequired("approval expired");}
  if (approval.status !== "APPROVED") {throw approvalRequired("approval is not approved");}
  if (draft.payload_hash && approval.payload_hash !== draft.payload_hash) {throw approvalStale("approved content has changed");}
  if (draft.mode === MANUAL && !draft.confirmed_submitted) {
    throw fieldError("confirmedSubmitted", "manual submission requires confirming the external submission completed");
  }
  const stage = String(app.stage);
  if (TERMINAL.has(stage)) {throw transition("application is closed");}
  const move = stage !== "APPLIED" && !afterApplied(stage);
  const now = ts(ctx.now);
  const sub = {
    id: crypto.randomUUID(), application_id: appId, mode: draft.mode, adapter: draft.adapter, status: "SUCCEEDED",
    document_version_ids: uuids(draft.document_version_ids), approval_id: approvalId, receipt_url: null, error_code: null,
    created_at: now, updated_at: now,
  };
  // The application row is locked before the approval is used, so a change made meanwhile is seen and nothing is written.
  const done = await oneLoose(ctx,
    `WITH ap AS (UPDATE approvals SET revision = revision + 1, status = 'CONSUMED', consumed_at = $3, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND revision = $4
         AND EXISTS (SELECT 1 FROM applications WHERE id = $6 AND user_id = $2 AND revision = $10 FOR NO KEY UPDATE) RETURNING id),
     sub AS (INSERT INTO submissions (${SUB_COLS}) SELECT $5, $2, $6, $7, $8, 'SUCCEEDED', $9::jsonb, ap.id, NULL, NULL, $3, $3 FROM ap RETURNING id),
     app AS (UPDATE applications SET revision = revision + 1, stage = 'APPLIED', applied_at = $3, updated_at = $3,
       stage_entered_at = COALESCE(stage_entered_at, '{}'::jsonb) || CASE WHEN COALESCE(stage_entered_at, '{}'::jsonb) ? 'APPLIED' THEN '{}'::jsonb ELSE jsonb_build_object('APPLIED', $3::timestamptz) END
       FROM ap WHERE applications.id = $6 AND applications.user_id = $2 AND applications.revision = $10 AND $11 RETURNING applications.id),
     moved AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $12, $2, app.id, 'STAGE_CHANGED', $13::jsonb, $3 FROM app),
     logged AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $14, $2, $6, 'SUBMISSION', $15::jsonb, $3 FROM sub)
     SELECT ap.id FROM ap`,
    `WITH ap AS (UPDATE approvals SET revision = revision + 1, status = 'CONSUMED', consumed_at = $3, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND revision = $4
         AND EXISTS (SELECT 1 FROM applications WHERE id = $6 AND user_id = $2 AND revision = $10 FOR NO KEY UPDATE) RETURNING id),
     sub AS (INSERT INTO submissions (${SUB_COLS}) SELECT $5, $2, $6, $7, $8, 'SUCCEEDED', $9::jsonb, ap.id, NULL, NULL, $3, $3 FROM ap RETURNING id),
     app AS (UPDATE applications SET revision = revision + 1, stage = 'APPLIED', applied_at = $3, updated_at = $3
       FROM ap WHERE applications.id = $6 AND applications.user_id = $2 AND applications.revision = $10 AND $11 RETURNING applications.id),
     moved AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $12, $2, app.id, 'STAGE_CHANGED', $13::jsonb, $3 FROM app),
     logged AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $14, $2, $6, 'SUBMISSION', $15::jsonb, $3 FROM sub)
     SELECT ap.id FROM ap`,
    [approvalId, ctx.user.id, now, Number(approval.revision), sub.id, appId, sub.mode, sub.adapter,
      JSON.stringify(sub.document_version_ids), expected, move, crypto.randomUUID(),
      JSON.stringify({ from: stage, to: "APPLIED" }), crypto.randomUUID(),
      JSON.stringify({ submissionId: sub.id, mode: sub.mode, status: "SUCCEEDED" })]);
  if (!done) {
    const latest = await loadApp(ctx, appId);
    if (Number(latest.revision) !== expected) {throw conflict(latest.revision);}
    await failedUpdate(ctx, "approvals", approvalId);
  }
  return data(201, submissionDto(sub), ctx.rid);
};

export const listSubmissions = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadApp(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, SUB_COLS, "submissions", ["user_id = $1", "application_id = $2"], [ctx.user.id, id], page, submissionDto);
};
