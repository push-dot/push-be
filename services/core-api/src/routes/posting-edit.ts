import { isUndefinedColumn, one, query, withCalendar } from "../db.ts";
import type { Query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { moveDeadlineEvents } from "./calendar.ts";
import { enqueueIngestAfterSave } from "../jobs/ingest.ts";
import { searchFields } from "../hangul.ts";
import { HttpError, data, fieldError, jsonList, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult } from "../page.ts";
import { switchedOff } from "../switches.ts";
import type { Ctx } from "../types.ts";
import {
  sentByApply, JOB_CATEGORIES, unprocessable, notFound, readObject, rejectFields, textOf, intOf, dateOf, httpsUrl,
  stringList, imageKeyOf, jsonObject, isJsonObject, postingDto, POSTING_COLS, withPublicStatus,
} from "./recruiting-shared.ts";
import { EMPLOYMENT, DRAFT_SOURCE_COL, postingFlags, applicantCountSql } from "./posting-lists.ts";
import { langOf } from "../reply-lang.ts";

const DRAFT_SOURCES = new Set(["AGENT", "MANUAL"]);

const POSTING_STATUSES = new Set(["DRAFT", "OPEN", "CLOSED"]);

const APPLICANT_COUNT_RETURNING =
  `(SELECT count(*)::int FROM applications a JOIN jobs j ON j.id = a.job_id WHERE j.source_posting_id = job_postings.id AND ${sentByApply("a")}) AS applicant_count`;

const verifiedCompany = async (ctx: Ctx): Promise<{ id: string; name: string }> => {
  const row = await one(ctx.deps.query,
    "SELECT c.id, c.name FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1 AND c.verified_at IS NOT NULL",
    [ctx.user.id]);
  if (!row) {throw new HttpError(403, "FORBIDDEN", "verified company required");}
  return { id: String(row.id), name: String(row.name ?? "") };
};

/** Every write that leaves a posting open goes through here. 409, because the web shows the message of a 409. */
const refuseOpenPosting = (ctx: Ctx): void => {
  if (!switchedOff(ctx.env, "REAL_POSTINGS_ENABLED")) {return;}
  throw new HttpError(409, "POSTINGS_NOT_AVAILABLE", langOf(ctx.request.headers.get("accept-language"), ctx.user.locale) === "en"
    ? "Publishing job postings isn't available yet. You can save a draft." : "공고 등록은 준비 중이에요. 지금은 초안으로 저장할 수 있어요.");
};

/** A deadline day before today in Korea is refused. */
const refusePastDeadline = (ctx: Ctx, day: string | null): void => {
  if (day && day < new Date(ctx.now.getTime() + 9 * 60 * 60_000).toISOString().slice(0, 10)) {
    throw unprocessable("deadline", "must not be in the past");
  }
};

const dayOf = (deadline: unknown): string | null => deadline ? String(deadline).slice(0, 10) : null;

export async function createPosting(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "updatedAt", "revision", "id", "companyUserId"]);
  const title = textOf(body.title, "title", 1, 300);
  if (typeof body.jobCategory !== "string" || !JOB_CATEGORIES.has(body.jobCategory)) {
    throw unprocessable("jobCategory", "unsupported jobCategory");
  }
  const careerMin = intOf(body.careerMin, "careerMin", 0, 80);
  const careerMax = body.careerMax === null || body.careerMax === undefined ? null : intOf(body.careerMax, "careerMax", 0, 80);
  if (careerMax !== null && careerMax !== undefined && careerMax < careerMin) {throw fieldError("careerMax", "must be greater than or equal to careerMin");}
  const location = textOf(body.location, "location", 1, 80);
  if (typeof body.employmentType !== "string" || !EMPLOYMENT.has(body.employmentType)) {
    throw unprocessable("employmentType", "unsupported employmentType");
  }
  const description = textOf(body.description, "description", 1, 50_000);
  const skills = stringList(body.skills, "skills", 30, 40);
  const requirements = stringList(body.requirements, "requirements", 50, 500);
  const preferred = stringList(body.preferred, "preferred", 50, 500);
  let workConditions: JsonObject = {};
  if (body.workConditions !== null && body.workConditions !== undefined) {
    if (!isJsonObject(body.workConditions)) {
      throw fieldError("workConditions", "must be an object");
    }
    workConditions = body.workConditions;
  }
  const imageKey = imageKeyOf(body.imageKey, "imageKey");
  let sourceUrl: string | null = null;
  if (body.sourceUrl !== null && body.sourceUrl !== undefined) {
    sourceUrl = textOf(body.sourceUrl, "sourceUrl", 1, 2000);
    if (!httpsUrl(sourceUrl)) {throw fieldError("sourceUrl", "must be an http(s) URL without credentials");}
  }
  const deadline = dateOf(body.deadline, "deadline");
  let postingStatus: "DRAFT" | "OPEN" = "OPEN";
  if (body.status !== null && body.status !== undefined) {
    if (body.status !== "DRAFT" && body.status !== "OPEN") {throw fieldError("status", "invalid status");}
    postingStatus = body.status;
  }
  if (body.draftSource !== null && body.draftSource !== undefined && !(typeof body.draftSource === "string" && DRAFT_SOURCES.has(body.draftSource))) {
    throw fieldError("draftSource", "must be AGENT or MANUAL");
  }
  const draftSource = body.draftSource === null || body.draftSource === undefined ? null : String(body.draftSource);
  const account = await verifiedCompany(ctx);
  if (postingStatus === "OPEN") {refuseOpenPosting(ctx);}
  refusePastDeadline(ctx, deadline);
  const company = body.company === null || body.company === undefined ? account.name : textOf(body.company, "company", 1, 200).trim();
  if (!company) {throw fieldError("company", "company must be 1-200 characters");}
  const fields = searchFields(`${title} ${company}`);
  const id = ctx.rowId ?? crypto.randomUUID();
  const now = ctx.now.toISOString();
  const base = [id, account.id, company, title, body.jobCategory, careerMin, careerMax, location, body.employmentType, description,
    JSON.stringify(requirements), JSON.stringify(workConditions), JSON.stringify(skills), JSON.stringify(preferred), imageKey, sourceUrl, deadline,
    fields.text, fields.choseong, fields.jamo, now, postingStatus];
  // Older schemas lack draft_source (0040) and created_by; fall back one column set at a time.
  const tiers: Array<[string, string, Array<unknown>]> = [
    [", created_by, draft_source", ",$23,$24::text", [ctx.user.id, draftSource]],
    [", created_by", ",$23", [ctx.user.id]],
    ["", "", []],
  ];
  for (const [at, [cols, vals, extra]] of tiers.entries()) {
    try {
      await query(ctx.deps.query,
        `INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, career_max, location, employment_type, description, requirements, work_conditions, skills, preferred, image_key, source_url, deadline, closed_at, revision, search_text, search_choseong, search_jamo, created_at, status${cols})
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,NULL,1,$18,$19,$20,$21,$22${vals})`,
        [...base, ...extra]);
      break;
    } catch (error) {
      if (!isUndefinedColumn(error) || at === tiers.length - 1) {throw error;}
    }
  }
  ctx.deps.cache?.clear();
  await enqueueIngestAfterSave(ctx, { postingId: id });
  return data(201, postingDto({
    id, company, title, job_category: body.jobCategory, image_key: imageKey, skills, career_min: careerMin,
    career_max: careerMax, location, employment_type: body.employmentType, deadline, source_url: sourceUrl,
    created_at: now, bookmarked: false, applied: false, description, requirements, work_conditions: workConditions,
    preferred, revision: 1, closed_at: null, status: postingStatus, applicant_count: 0,
    new_applicant_count: 0, created_by_name: ctx.user.displayName, draft_source: draftSource,
  }, true, true), ctx.rid);
}

export const expectedRevisionOf = (body: JsonObject): number => {
  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    throw fieldError("expectedRevision", "invalid expectedRevision");
  }
  return body.expectedRevision;
};

export const revisionConflict = (currentRevision: number): HttpError =>
  new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision });

const POSTING_RETURNING = `id, company, title, job_category, image_key, skills, career_min, career_max, location, employment_type, deadline, source_url, created_at, revision, preferred, closed_at, is_sample, description, requirements, work_conditions, status`;

const DRAFT_SOURCE_RETURNING = "to_jsonb(job_postings) ->> 'draft_source' AS draft_source";

export const patchPosting = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "updatedAt", "revision", "id", "companyUserId", "closedAt"]);
  const expected = expectedRevisionOf(body);
  if ("status" in body && body.status !== "DRAFT" && body.status !== "OPEN") {
    throw fieldError("status", "invalid status");
  }
  const company = await verifiedCompany(ctx);
  const current = await one(ctx.deps.query,
    `SELECT ${POSTING_RETURNING} FROM job_postings WHERE id = $1 AND company_id = $2`,
    [id, company.id]);
  if (!current) {throw notFound();}
  if (current.closed_at !== null && current.closed_at !== undefined && body.status === "OPEN") {throw fieldError("status", "invalid status");}
  if (Number(current.revision) !== expected) {throw revisionConflict(Number(current.revision));}
  const next = { ...current };
  if ("title" in body) {next.title = textOf(body.title, "title", 1, 300);}
  if ("company" in body) {next.company = textOf(body.company, "company", 1, 200).trim();}
  if ("jobCategory" in body) {
    if (typeof body.jobCategory !== "string" || !JOB_CATEGORIES.has(body.jobCategory)) {
      throw unprocessable("jobCategory", "unsupported jobCategory");
    }
    next.job_category = body.jobCategory;
  }
  if ("careerMin" in body) {next.career_min = intOf(body.careerMin, "careerMin", 0, 80);}
  if ("careerMax" in body) {next.career_max = body.careerMax === null || body.careerMax === undefined ? null : intOf(body.careerMax, "careerMax", 0, 80);}
  const careerMin = Number(next.career_min ?? 0);
  const careerMax = next.career_max === null || next.career_max === undefined ? null : Number(next.career_max);
  if (careerMax !== null && careerMax !== undefined && careerMax < careerMin) {throw fieldError("careerMax", "must be greater than or equal to careerMin");}
  if ("location" in body) {next.location = textOf(body.location, "location", 1, 80);}
  if ("employmentType" in body) {
    if (typeof body.employmentType !== "string" || !EMPLOYMENT.has(body.employmentType)) {
      throw unprocessable("employmentType", "unsupported employmentType");
    }
    next.employment_type = body.employmentType;
  }
  if ("description" in body) {next.description = textOf(body.description, "description", 1, 50_000);}
  if ("skills" in body) {next.skills = stringList(body.skills, "skills", 30, 40);}
  if ("requirements" in body) {next.requirements = stringList(body.requirements, "requirements", 50, 500);}
  if ("preferred" in body) {next.preferred = stringList(body.preferred, "preferred", 50, 500);}
  if ("workConditions" in body) {
    if (body.workConditions !== null && body.workConditions !== undefined && (typeof body.workConditions !== "object" || Array.isArray(body.workConditions))) {
      throw fieldError("workConditions", "must be an object");
    }
    next.work_conditions = body.workConditions ?? {};
  }
  if ("imageKey" in body) {next.image_key = imageKeyOf(body.imageKey, "imageKey");}
  if ("sourceUrl" in body) {
    if (body.sourceUrl === null || body.sourceUrl === undefined) {next.source_url = null;}
    else {
      const sourceUrl = textOf(body.sourceUrl, "sourceUrl", 1, 2000);
      if (!httpsUrl(sourceUrl)) {throw fieldError("sourceUrl", "must be an http(s) URL without credentials");}
      next.source_url = sourceUrl;
    }
  }
  if ("deadline" in body) {next.deadline = dateOf(body.deadline, "deadline");}
  if ("status" in body) {next.status = body.status;}
  if (!current.closed_at && (next.status ?? "OPEN") === "OPEN") {refuseOpenPosting(ctx);}
  // The web sends every field each time: the stored day sent again is no change. Publishing a draft checks it anyway.
  if (dayOf(next.deadline) !== dayOf(current.deadline) || (current.status === "DRAFT" && next.status === "OPEN")) {
    refusePastDeadline(ctx, dayOf(next.deadline));
  }
  const fields = searchFields(`${String(next.title ?? "")} ${String(next.company ?? "")}`);
  const save = (q: Query) => one(q,
    `UPDATE job_postings SET company = $3, title = $4, job_category = $5, career_min = $6, career_max = $7, location = $8, employment_type = $9, description = $10, requirements = $11::jsonb, work_conditions = $12::jsonb, skills = $13::jsonb, preferred = $14::jsonb, image_key = $15, source_url = $16, deadline = $17, search_text = $18, search_choseong = $19, search_jamo = $20, status = $22, revision = revision + 1
     WHERE id = $1 AND company_id = $2 AND revision = $21
     RETURNING ${POSTING_RETURNING}, ${APPLICANT_COUNT_RETURNING}, ${DRAFT_SOURCE_RETURNING}`,
    [id, company.id, next.company, next.title, next.job_category, careerMin, careerMax, next.location, next.employment_type, next.description,
      JSON.stringify(jsonList(next.requirements)), JSON.stringify(jsonObject(next.work_conditions)), JSON.stringify(jsonList(next.skills)), JSON.stringify(jsonList(next.preferred)),
      next.image_key ?? null, next.source_url ?? null, next.deadline ?? null, fields.text, fields.choseong, fields.jamo, expected, next.status ?? "OPEN"]);
  const from = dayOf(current.deadline);
  const to = dayOf(next.deadline);
  // Two statements in one transaction: the second also sees an entry saved while the first waited for the row lock.
  // A deadline taken away, or given for the first time, leaves the calendar as it is.
  const updated = from && to && from !== to
    ? await withCalendar((calendar) => (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
      const row = await save(q);
      if (row && calendar) {await moveDeadlineEvents(q, id, from, to, ctx.now.toISOString());}
      return row;
    }))
    : await save(ctx.deps.query);
  if (!updated) {
    const again = await one(ctx.deps.query, "SELECT revision FROM job_postings WHERE id = $1 AND company_id = $2", [id, company.id]);
    if (!again) {throw notFound();}
    throw revisionConflict(Number(again.revision));
  }
  ctx.deps.cache?.clear();
  return data(200, postingDto({ ...updated, bookmarked: false, applied: false }, true, true), ctx.rid);
};

export const closePosting = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  const expected = expectedRevisionOf(body);
  const company = await verifiedCompany(ctx);
  const current = await one(ctx.deps.query,
    "SELECT id, revision, closed_at FROM job_postings WHERE id = $1 AND company_id = $2",
    [id, company.id]);
  if (!current) {throw notFound();}
  if ((current.closed_at !== null && current.closed_at !== undefined) || Number(current.revision) !== expected) {
    throw revisionConflict(Number(current.revision));
  }
  const updated = await one(ctx.deps.query,
    `UPDATE job_postings SET closed_at = $3, status = 'CLOSED', revision = revision + 1
     WHERE id = $1 AND company_id = $2 AND revision = $4 AND closed_at IS NULL
     RETURNING ${POSTING_RETURNING}, ${APPLICANT_COUNT_RETURNING}, ${DRAFT_SOURCE_RETURNING}`,
    [id, company.id, ctx.now.toISOString(), expected]);
  if (!updated) {
    const again = await one(ctx.deps.query, "SELECT revision FROM job_postings WHERE id = $1 AND company_id = $2", [id, company.id]);
    if (!again) {throw notFound();}
    throw revisionConflict(Number(again.revision));
  }
  ctx.deps.cache?.clear();
  return data(200, postingDto({ ...updated, bookmarked: false, applied: false }, true, true), ctx.rid);
};

export const listCompanyPostings = async (ctx: Ctx): Promise<Response> => {
  const member = await one(ctx.deps.query, "SELECT company_id FROM company_members WHERE user_id = $1 LIMIT 1", [ctx.user.id]);
  if (!member) {throw notFound();}
  const statusFilter = ctx.url.searchParams.get("status");
  if (statusFilter !== null && statusFilter !== undefined && !POSTING_STATUSES.has(statusFilter)) {throw unprocessable("status", "unsupported status");}
  const page = pageOf(ctx.url);
  const loaded = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id, String(member.company_id)];
    let where = " FROM job_postings p WHERE p.company_id = $2";
    if (statusFilter === "DRAFT" && !withStatus) {return { total: 0, rows: { rows: [], rowCount: 0 } };}
    if (withStatus && statusFilter) {
      params.push(statusFilter);
      where += ` AND p.status = $${params.length}`;
    } else if (!withStatus && statusFilter === "OPEN") {where += " AND p.closed_at IS NULL";}
    else if (!withStatus && statusFilter === "CLOSED") {where += " AND p.closed_at IS NOT NULL";}
    const count = await one(ctx.deps.query, "SELECT count(*)::int AS total" + where + " AND $1::uuid IS NOT NULL", params.slice());
    const total = Number(count?.total ?? 0);
    const cols = withStatus ? `${POSTING_COLS}, p.status` : POSTING_COLS;
    const unseen = `(SELECT count(*)::int FROM applications a JOIN jobs j ON j.id = a.job_id WHERE j.source_posting_id = p.id AND ${sentByApply("a")} AND (to_jsonb(a) ->> 'company_seen_at') IS NULL) AS new_applicant_count`;
    const creator = "(SELECT u.display_name FROM users u WHERE u.id = NULLIF(to_jsonb(p) ->> 'created_by', '')::uuid) AS created_by_name";
    let sql = `SELECT ${cols}, ${applicantCountSql()}, ${unseen}, ${creator}, ${DRAFT_SOURCE_COL}, ${postingFlags("$1")}` + where;
    if (page.cursor) {
      params.push(page.cursor.createdAt, page.cursor.id);
      sql += ` AND (p.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
    }
    params.push(page.limit + 1);
    sql += ` ORDER BY p.created_at DESC, p.id DESC LIMIT $${params.length}`;
    const rows = await query(ctx.deps.query, sql, params);
    return { total, rows };
  });
  const mapped = loaded.rows.rows.map((row) => ({ item: postingDto(row, false, true), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, loaded.total);
};
