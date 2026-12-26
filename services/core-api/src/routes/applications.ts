import { likeContains } from "../hangul.ts";
import { parseTimeField, strictBody } from "../body.ts";
import { isUndefinedColumn, one, query } from "../db.ts";
import { data, fieldError, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { getSent, getSentFile } from "./application-copy.ts";
import { TERMINAL, afterApplied, notFound, APP_SELECT, appDto, loadApp, APP_COLS, EVENT_COLS, conflict, transition, stageEnteredAt, oneLoose, failedUpdate, eventDto } from "./applications-shared.ts";
import type { Row } from "./applications-shared.ts";
import { loadFit } from "./application-fit.ts";
import { createSubmissionDraft, submitApplication, listSubmissions } from "./application-submissions.ts";

const STAGE_ORDER = ["DISCOVERED", "PREPARING", "READY", "APPLIED", "SCREENING", "INTERVIEW", "OFFER", "ACCEPTED"];

const validStage = (stage: string): boolean => STAGE_ORDER.includes(stage) || stage === "REJECTED" || stage === "WITHDRAWN";
const APPLIED_STAGES = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER", ...TERMINAL];
const isApplied = (stage: string, appliedAt: unknown): boolean => (appliedAt !== null && appliedAt !== undefined) || TERMINAL.has(stage) || stage === "APPLIED" || afterApplied(stage);

const canPatchStage = (from: string, to: string): boolean => {
  if (from === to) {return true;}
  if (TERMINAL.has(from)) {return false;}
  if (to === "REJECTED" || to === "WITHDRAWN") {return true;}
  if (to === "APPLIED") {return false;}
  return STAGE_ORDER.indexOf(to) === STAGE_ORDER.indexOf(from) + 1;
};

const queryLoose = async (ctx: Ctx, sql: string, fallback: string, params: Array<unknown>): Promise<void> => {
  try {
    await query(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    await query(ctx.deps.query, fallback, params);
  }
};

const loadJob = async (ctx: Ctx, jobId: string): Promise<Row> => {
  const row = await one(ctx.deps.query, "SELECT company, title, source_posting_id, source_url FROM jobs WHERE id = $1 AND user_id = $2", [jobId, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

const listApplications = async (ctx: Ctx): Promise<Response> => {
  const page = pageOf(ctx.url);
  const stage = ctx.url.searchParams.get("stage") || null;
  if (stage !== null && !validStage(stage)) {throw fieldError("stage", "unsupported stage");}
  const where = ["user_id = $1"];
  const params: Array<unknown> = [ctx.user.id];
  if (stage) {
    params.push(stage);
    where.push(`stage = $${params.length}`);
  }
  const q = ctx.url.searchParams.get("query") || "";
  if (q) {
    params.push(likeContains(q), likeContains(q));
    where.push(`(company ILIKE $${params.length - 1} ESCAPE '\\' OR title ILIKE $${params.length} ESCAPE '\\')`);
  }
  const applied = ctx.url.searchParams.get("applied");
  if (applied !== null && applied !== "true" && applied !== "false") {throw fieldError("applied", "must be true or false");}
  if (applied === "true") {
    params.push(APPLIED_STAGES);
    where.push(`(applied_at IS NOT NULL OR stage = ANY($${params.length}::text[]))`);
  }
  return listPage(ctx.deps.query, ctx.rid, APP_SELECT, "applications", where, params, page, appDto, applied === "true");
};

const getApplication = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const row = await loadApp(ctx, id);
  const dto = appDto(row);
  const fit = await loadFit(ctx, id);
  return data(200, fit ? { ...dto, fit } : dto, ctx.rid);
};

const createApplication = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, { jobId: { kind: "uuid", required: true }, notes: { kind: "str" } });
  const jobId = String(values.jobId);
  const job = await loadJob(ctx, jobId);
  const now = ts(ctx.now);
  const row = {
    id: ctx.rowId ?? crypto.randomUUID(), revision: 1, job_id: jobId, posting_id: job.source_posting_id, source_url: job.source_url, company: job.company, title: job.title,
    stage: "DISCOVERED", notes: String(values.notes ?? ""), applied_at: null, next_action_at: null,
    imported: false, created_at: now, updated_at: now, stage_entered_at: { DISCOVERED: now },
  };
  await queryLoose(ctx,
    `INSERT INTO applications (${APP_COLS}, stage_entered_at) VALUES ($1,$2,1,$3,$4,$5,'DISCOVERED',$6,NULL,NULL,false,$7,$7, jsonb_build_object('DISCOVERED', $7::timestamptz))`,
    `INSERT INTO applications (${APP_COLS}) VALUES ($1,$2,1,$3,$4,$5,'DISCOVERED',$6,NULL,NULL,false,$7,$7)`,
    [row.id, ctx.user.id, jobId, row.company, row.title, row.notes, now]);
  return data(201, appDto(row), ctx.rid);
};

const importApplication = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    jobId: { kind: "uuid", required: true },
    stage: { kind: "str", required: true },
    appliedAt: { kind: "str", required: true },
    notes: { kind: "str" },
    confirmed: { kind: "bool" },
  });
  const appliedAt = parseTimeField(values.appliedAt, "appliedAt");
  if (values.confirmed !== true) {throw fieldError("confirmed", "must be true to record a past application");}
  const stage = String(values.stage);
  if (!validStage(stage) || stage === "DISCOVERED") {throw fieldError("stage", "unsupported stage for import");}
  const jobId = String(values.jobId);
  const job = await loadJob(ctx, jobId);
  const now = ts(ctx.now);
  const row = {
    id: ctx.rowId ?? crypto.randomUUID(), revision: 1, job_id: jobId, posting_id: job.source_posting_id, source_url: job.source_url, company: job.company, title: job.title, stage,
    notes: String(values.notes ?? ""), applied_at: appliedAt, next_action_at: null, imported: true,
    created_at: now, updated_at: now, stage_entered_at: { [stage]: now },
  };
  await queryLoose(ctx,
    `WITH app AS (INSERT INTO applications (${APP_COLS}, stage_entered_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,NULL,true,$9,$9, jsonb_build_object($6::text, $9::timestamptz)) RETURNING id)
     INSERT INTO application_events (${EVENT_COLS}) SELECT $10, $2, app.id, 'IMPORTED', $11::jsonb, $9 FROM app`,
    `WITH app AS (INSERT INTO applications (${APP_COLS}) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8,NULL,true,$9,$9) RETURNING id)
     INSERT INTO application_events (${EVENT_COLS}) SELECT $10, $2, app.id, 'IMPORTED', $11::jsonb, $9 FROM app`,
    [row.id, ctx.user.id, jobId, row.company, row.title, stage, row.notes, appliedAt, now,
      crypto.randomUUID(), JSON.stringify({ stage, appliedAt })]);
  return data(201, appDto(row), ctx.rid);
};

const patchApplication = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values, present } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    stage: { kind: "str", nullable: true },
    notes: { kind: "str", nullable: true },
    nextActionAt: { kind: "str", nullable: true },
  });
  let nextAt: string | null = null;
  let clearNext = false;
  if (present.has("nextActionAt")) {
    if (values.nextActionAt === null) {clearNext = true;}
    else {nextAt = parseTimeField(values.nextActionAt, "nextActionAt");}
  }
  const expected = Number(values.expectedRevision);
  const app = await loadApp(ctx, id);
  if (Number(app.revision) !== expected) {throw conflict(app.revision);}
  const now = ts(ctx.now);
  let event: { from: string; to: string } | null = null;
  if ((values.stage !== null && values.stage !== undefined)) {
    const to = String(values.stage);
    const from = String(app.stage);
    if (!validStage(to)) {throw fieldError("stage", "unsupported stage");}
    if (to === "APPLIED" && from !== "APPLIED") {throw transition("APPLIED can only be reached through submissions");}
    if (!canPatchStage(from, to)) {throw transition(`cannot move from ${from} to ${to}`);}
    if (to !== from) {
      const times = stageEnteredAt(app);
      if (now && !times[to]) {times[to] = now;}
      app.stage_entered_at = times;
      app.stage = to;
      if (to === "APPLIED") {app.applied_at = now;}
      event = { from, to };
    }
  }
  if ((values.notes !== null && values.notes !== undefined)) {app.notes = values.notes;}
  if (clearNext) {app.next_action_at = null;}
  else if (nextAt !== null) {app.next_action_at = nextAt;}
  app.updated_at = now;
  const patchParams = [id, ctx.user.id, app.stage, app.notes, (app.applied_at === null || app.applied_at === undefined) ? null : ts(app.applied_at),
    (app.next_action_at === null || app.next_action_at === undefined) ? null : ts(app.next_action_at), Boolean(app.imported), now, expected,
    crypto.randomUUID(), JSON.stringify(event ?? {}), event !== null];
  const updated = await oneLoose(ctx,
    `WITH upd AS (UPDATE applications SET revision = revision + 1, stage = $3, notes = $4, applied_at = $5, next_action_at = $6, imported = $7, updated_at = $8,
       stage_entered_at = COALESCE(stage_entered_at, '{}'::jsonb) || CASE WHEN COALESCE(stage_entered_at, '{}'::jsonb) ? $3 THEN '{}'::jsonb ELSE jsonb_build_object($3, $8::timestamptz) END
       WHERE id = $1 AND user_id = $2 AND revision = $9 RETURNING id),
     ev AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $10, $2, upd.id, 'STAGE_CHANGED', $11::jsonb, $8 FROM upd WHERE $12)
     SELECT id FROM upd`,
    `WITH upd AS (UPDATE applications SET revision = revision + 1, stage = $3, notes = $4, applied_at = $5, next_action_at = $6, imported = $7, updated_at = $8
       WHERE id = $1 AND user_id = $2 AND revision = $9 RETURNING id),
     ev AS (INSERT INTO application_events (${EVENT_COLS}) SELECT $10, $2, upd.id, 'STAGE_CHANGED', $11::jsonb, $8 FROM upd WHERE $12)
     SELECT id FROM upd`,
    patchParams);
  if (!updated) {await failedUpdate(ctx, "applications", id);}
  app.revision = expected + 1;
  return data(200, appDto(app), ctx.rid);
};

const applicationTimeline = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadApp(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, EVENT_COLS, "application_events", ["user_id = $1", "application_id = $2"], [ctx.user.id, id], page, eventDto);
};

const applicationChecklist = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const app = await loadApp(ctx, id);
  const counts = await one(ctx.deps.query,
    `SELECT (SELECT count(*) FROM career_evidence WHERE user_id = $1 AND NOT archived) AS evidence,
       (SELECT count(*) FROM gap_analyses WHERE user_id = $1 AND application_id = $2) AS analyses,
       (SELECT count(*) FROM documents WHERE user_id = $1 AND application_id = $2 AND status = 'FINALIZED') AS documents,
       (SELECT count(*) FROM interviews WHERE user_id = $1 AND application_id = $2) AS interviews`,
    [ctx.user.id, id]);
  const stage = String(app.stage);
  const applied = isApplied(stage, app.applied_at);
  return data(200, {
    items: [
      { key: "evidence", label: "Career evidence collected", completed: Number(counts?.evidence) > 0 },
      { key: "analysis", label: "Gap analysis completed", completed: Number(counts?.analyses) > 0 },
      { key: "document_finalized", label: "Document finalized", completed: Number(counts?.documents) > 0 },
      { key: "applied", label: "Application submitted", completed: applied },
      { key: "interview_prep", label: "Interview session scheduled", completed: Number(counts?.interviews) > 0 },
    ],
    automationEnabled: false,
  }, ctx.rid);
};

export const dispatchApplications = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/applications") {
    if (method === "GET") {return listApplications(ctx);}
    if (method === "POST") {return createApplication(ctx);}
    return null;
  }
  if (path === "/api/v1/applications/import") {return method === "POST" ? importApplication(ctx) : null;}
  const file = path.match(/^\/api\/v1\/applications\/([^/]+)\/sent\/files\/([^/]+)$/);
  if (file) {return method === "GET" ? getSentFile(ctx, file[1], file[2]) : null;}
  const m = path.match(/^\/api\/v1\/applications\/([^/]+)(?:\/([a-z-]+))?$/);
  if (!m) {return null;}
  const [, id, sub] = m;
  if (!sub && method === "GET") {return getApplication(ctx, id);}
  if (!sub && method === "PATCH") {return patchApplication(ctx, id);}
  if (sub === "sent" && method === "GET") {return getSent(ctx, id);}
  if (sub === "timeline" && method === "GET") {return applicationTimeline(ctx, id);}
  if (sub === "checklist" && method === "GET") {return applicationChecklist(ctx, id);}
  if (sub === "submission-drafts" && method === "POST") {return createSubmissionDraft(ctx, id);}
  if (sub === "submissions" && method === "POST") {return submitApplication(ctx, id);}
  if (sub === "submissions" && method === "GET") {return listSubmissions(ctx, id);}
  return null;
};
