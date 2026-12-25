import { isLockTimeout, isMissingRelation, isUndefinedColumn, isUnique, namesUndefinedColumn, one, query, withCalendar } from '../db.ts';
import type { Query } from "../db.ts";
import { boundTransaction, lockOwner } from "../billing/credits.ts";
import { applyConsentOf } from "../apply-consent.ts";
import { langOf } from "./agenda.ts";
import { missingContact } from "./contact.ts";
import type { JsonObject } from "../json.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { searchFields } from "../hangul.ts";
import {
  HttpError, asBool, data, fieldError, jsonList, noContent, pageBody, requireUuid,
} from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import { switchedOff } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { stageEnteredAt } from "./applications.ts";
import {
  applicationFiles, objectOf, snapshotDocuments, snapshotText, storedFileResponse, tenureOf, textOrNull,
} from "./application-copy.ts";
import { DEADLINE_EVENT_COLS, ON_DEADLINE_EVENT, deadlineEventSelect } from "./calendar.ts";
import {
  sentByApply,
  sentToCompany,
  JOB_CATEGORIES,
  unprocessable,
  notFound,
  readObject,
  rejectFields,
  textOf,
  intOf,
  dateOf,
  httpsUrl,
  openableUrl,
  stringList,
  imageKeyOf,
  jsonObject,
  isJsonObject,
  NOT_DELETING,
  postingDto,
  POSTING_COLS,
  openClause,
  deadlineOpen,
  withPublicStatus,
  notify,
} from "./recruiting-shared.ts";
import {
  EMPLOYMENT, DRAFT_SOURCE_COL, postingFlags, applicantCountSql, listPostings, listPostingLocations, listSkills,
  listPostingFacets, getPosting,
} from "./posting-lists.ts";

const DRAFT_SOURCES = new Set(["AGENT", "MANUAL"]);

const POSTING_STATUSES = new Set(["DRAFT", "OPEN", "CLOSED"]);

const EMPLOYER_STAGES = new Set(["SCREENING", "INTERVIEW", "OFFER", "REJECTED"]);

const TERMINAL_STAGES = new Set(["ACCEPTED", "REJECTED", "WITHDRAWN"]);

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

async function createPosting(ctx: Ctx): Promise<Response> {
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
  const id = crypto.randomUUID();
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
  await enqueueIngest(ctx, { postingId: id });
  return data(201, postingDto({
    id, company, title, job_category: body.jobCategory, image_key: imageKey, skills, career_min: careerMin,
    career_max: careerMax, location, employment_type: body.employmentType, deadline, source_url: sourceUrl,
    created_at: now, bookmarked: false, applied: false, description, requirements, work_conditions: workConditions,
    preferred, revision: 1, closed_at: null, status: postingStatus, applicant_count: 0,
    new_applicant_count: 0, created_by_name: ctx.user.displayName, draft_source: draftSource,
  }, true, true), ctx.rid);
}

async function requireOpenPosting(ctx: Ctx, idRaw: string): Promise<string> {
  const id = requireUuid(idRaw, "id");
  const row = await withPublicStatus((withStatus) => one(ctx.deps.query,
    `SELECT p.id FROM job_postings p WHERE p.id = $1 AND ${openClause(withStatus)}`,
    [id]));
  if (!row) {throw notFound();}
  return id;
}

const BOOKMARK_INSERT = "INSERT INTO bookmarks (user_id, posting_id, created_at) VALUES ($1,$2,$3::timestamptz) ON CONFLICT (user_id, posting_id) DO NOTHING";

const bookmarkSql = (calendar: boolean): string => calendar ? `WITH bk AS (${BOOKMARK_INSERT})
  INSERT INTO calendar_events (${DEADLINE_EVENT_COLS})
  ${deadlineEventSelect("$1::uuid", "NULL::uuid", "$3::timestamptz")}
  FROM job_postings p WHERE p.id = $2 AND p.deadline >= ($3::timestamptz AT TIME ZONE 'Asia/Seoul')::date
  ${ON_DEADLINE_EVENT} DO NOTHING` : BOOKMARK_INSERT;

const unbookmarkSql = (calendar: boolean): string => calendar
  ? `WITH bk AS (DELETE FROM bookmarks WHERE user_id = $1 AND posting_id = $2)
  DELETE FROM calendar_events WHERE user_id = $1 AND posting_id = $2 AND application_id IS NULL`
  : "DELETE FROM bookmarks WHERE user_id = $1 AND posting_id = $2";

async function bookmarkPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = await requireOpenPosting(ctx, idRaw);
  await withCalendar((calendar) => query(ctx.deps.query, bookmarkSql(calendar), [ctx.user.id, id, ctx.now.toISOString()]));
  return noContent(ctx.rid);
}

async function unbookmarkPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query, "SELECT id FROM job_postings WHERE id = $1", [id]);
  if (!row) {throw notFound();}
  await withCalendar((calendar) => query(ctx.deps.query, unbookmarkSql(calendar), [ctx.user.id, id]));
  return noContent(ctx.rid);
}

function applicationDto(row: Row) {
  return {
    id: String(row.id),
    revision: Number(row.revision ?? 1),
    jobId: String(row.job_id),
    postingId: row.posting_id ? String(row.posting_id) : null,
    sourceUrl: openableUrl(row.source_url),
    company: String(row.company ?? ""),
    title: String(row.title ?? ""),
    stage: String(row.stage ?? "APPLIED"),
    notes: String(row.notes ?? ""),
    appliedAt: ts(row.applied_at),
    nextActionAt: ts(row.next_action_at),
    imported: asBool(row.imported),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
    fitScore: (row.fit_score === null || row.fit_score === undefined) || row.fit_score === "" ? null : Number(row.fit_score),
    stageEnteredAt: stageEnteredAt(row),
    companyConsent: row.company_consent_version ? { version: String(row.company_consent_version), agreedAt: ts(row.company_consented_at) } : null,
    sentToCompany: asBool(row.sent_to_company),
  };
}

const companyApplicationDto = (row: Row) => {
  // notes, nextActionAt and fitScore are the applicant's own tracking: never the company's.
  const { postingId: _postingId, sourceUrl: _sourceUrl, notes: _notes, stageEnteredAt: _stageEnteredAt, nextActionAt: _nextActionAt, fitScore: _fitScore, companyConsent: _companyConsent, sentToCompany: _sentToCompany, ...dto } = applicationDto(row);
  return dto;
};

const APPLICATION_COLS = `${sentToCompany("a")} AS sent_to_company, a.id, a.revision, a.job_id, a.company, a.title, a.stage, a.notes, a.applied_at, a.next_action_at, a.imported, a.created_at, a.updated_at, to_jsonb(a) -> 'stage_entered_at' AS stage_entered_at, a.company_consent_version, a.company_consented_at, j.source_posting_id AS posting_id, j.source_url AS source_url`;

const existingApplication = (ctx: Ctx, postingId: string) => one(ctx.deps.query,
  `SELECT ${APPLICATION_COLS}
   FROM applications a JOIN jobs j ON j.id = a.job_id
   WHERE a.user_id = $1 AND j.source_posting_id = $2
   ORDER BY ${sentByApply("a")} DESC, a.created_at DESC LIMIT 1`,
  [ctx.user.id, postingId]);

const idList = (value: unknown, field: string): Array<string> => {
  const raw = value === null || value === undefined ? [] : value;
  if (!Array.isArray(raw)) {throw fieldError(field, "must be an array");}
  return raw.map((item) => requireUuid(String(item), field));
};

/**
 * Job, application, event, document snapshots and file copies in one statement. Files are copied
 * from sources inside Postgres, so their bytes never travel through the Worker. A job is only created
 * when the caller has no application for the posting yet, which closes most of the double-apply window.
 */

/** An application is taken until the deadline, and after it from whoever accepted the company's offer for this posting. */
const takesApplication = (now: string, userId: string, postingId: string): string =>
  `(${deadlineOpen(`(${now}::timestamptz AT TIME ZONE 'Asia/Seoul')::date`)} OR EXISTS (SELECT 1 FROM offers o
    WHERE o.profile_user_id = ${userId} AND o.posting_id = ${postingId} AND o.status = 'ACCEPTED'))`;

const deadlinePassed = (language: string): HttpError => new HttpError(409, "POSTING_DEADLINE_PASSED",
  language === "en" ? "The application period has ended." : "지원 기간이 끝났어요.");

type ApplyTier = { calendar: boolean; stamp: boolean; snapshot: boolean };

const applySql = ({ calendar, stamp, snapshot }: ApplyTier): string => `WITH job AS (
    INSERT INTO jobs (id, user_id, revision, company, title, source_kind, source_url, source_text, requirements, preferred, keywords, risks, deadline, language, archived, created_at, updated_at, source_posting_id, search_choseong, search_jamo)
    SELECT $1, $2, 1, $4, $5, 'TEXT', NULL, $6, $7::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $8, '', false, $9, $9, $3, $10, $11
    WHERE NOT EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.user_id = $2 AND j.source_posting_id = $3)
      AND EXISTS (SELECT 1 FROM job_postings p WHERE p.id = $3 AND ${takesApplication("$9", "$2", "$3")})
    RETURNING id
  ), app AS (
    INSERT INTO applications (id, user_id, revision, job_id, company, title, stage, notes, applied_at, next_action_at, imported, created_at, updated_at, company_consent_version, company_consented_at${stamp ? ", stage_entered_at" : ""}${snapshot ? ", applicant_snapshot" : ""})
    SELECT $12, $2, 1, job.id, $4, $5, 'APPLIED', '', $9, NULL, false, $9, $9, $16::text, CASE WHEN $16::text IS NOT NULL THEN $9::timestamptz END${stamp ? ", jsonb_build_object('APPLIED', $9::timestamptz)" : ""}${snapshot ? `, (
      SELECT jsonb_build_object(
        'headline', p.headline,
        'jobCategory', p.job_category,
        'tenureYears', p.tenure_years,
        'careers', p.careers,
        'skills', p.skills,
        'capturedAt', $9::timestamptz
      ) FROM profiles p WHERE p.user_id = $2
    )` : ""} FROM job
    RETURNING id
  )${calendar ? `, cal AS (
    INSERT INTO calendar_events (${DEADLINE_EVENT_COLS})
    ${deadlineEventSelect("$2::uuid", "app.id", "$9::timestamptz")}
    FROM app JOIN job_postings p ON p.id = $3 WHERE p.deadline IS NOT NULL
    ${ON_DEADLINE_EVENT} DO UPDATE SET application_id = EXCLUDED.application_id, revision = calendar_events.revision + 1, updated_at = EXCLUDED.updated_at
  )` : ""}, ev AS (
    INSERT INTO application_events (id, user_id, application_id, type, payload, created_at)
    SELECT gen_random_uuid(), $2, app.id, 'APPLIED', $13::jsonb, $9 FROM app
  ), snaps AS (
    INSERT INTO application_snapshots (id, application_id, document_id, title, content, created_at)
    SELECT gen_random_uuid(), app.id, d.document_id, d.title, d.content, $9
    FROM app, jsonb_to_recordset($14::jsonb) AS d(document_id uuid, title text, content text)
  ), files AS (
    INSERT INTO application_files (id, application_id, source_id, document_id, file_name, mime_type, size, page_count, storage_key, object_key, created_at)
    SELECT gen_random_uuid(), app.id, s.id, NULL, COALESCE(s.file_name, ''), COALESCE(s.mime_type, 'application/octet-stream'), COALESCE(s.size, 0),
      s.page_count, COALESCE(s.path, s.id::text), s.object_key, $9
    FROM app, jsonb_array_elements_text($15::jsonb) AS r(id) JOIN sources s ON s.id = r.id::uuid AND s.user_id = $2
  )
  SELECT id FROM app`;

/** A file whose original held a registration number is not sent to a company, nor one that nobody has looked into yet. */
const refuseUncheckedFiles = (files: Array<Row>, language: string): void => {
  const refused = files.find((file) => file.original_removed) ?? files.find((file) => asBool(file.unchecked));
  if (!refused) {return;}
  const details = { sourceId: String(refused.id) };
  if (refused.original_removed) {
    throw new HttpError(409, "FILE_ORIGINAL_REMOVED", language === "en"
      ? "We deleted the original file because it contained a resident registration number. Please upload a file with the number hidden."
      : "주민등록번호가 있어서 원본 파일을 지웠어요. 번호를 가린 파일을 다시 올려 주세요.", details);
  }
  throw new HttpError(409, "FILE_NOT_CHECKED", language === "en"
    ? "We are still checking this file. Please try again in a moment." : "파일을 확인하고 있어요. 잠시 뒤에 다시 해 주세요.", details);
};

/** An application that was withdrawn is final: applying again stores nothing. */
const notWithdrawn = (application: Row, language: string): Row => {
  if (application.stage !== "WITHDRAWN") {return application;}
  throw new HttpError(409, "APPLICATION_WITHDRAWN", language === "en"
    ? "You withdrew your application, so you can't apply to this posting again." : "지원을 취소한 공고라서 다시 지원할 수 없어요.");
};

async function applyPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const language = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  const posting = await withPublicStatus((withStatus) => one(ctx.deps.query,
    `SELECT p.company, p.title, p.description, p.requirements, p.deadline, p.is_sample, NOT ${takesApplication("$2", "$3", "$1")} AS too_late
     FROM job_postings p WHERE p.id = $1 AND ${openClause(withStatus)}`,
    [id, ctx.now.toISOString(), ctx.user.id]));
  if (!posting) {throw notFound();}
  if (asBool(posting.is_sample)) {
    throw new HttpError(409, "SAMPLE_POSTING", language === "en"
      ? "This is a sample posting, so you can't apply." : "예시 공고라서 지원할 수 없어요.");
  }
  if (ctx.user.accountType === "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "employer account required");}
  const missing = await missingContact(ctx);
  if (missing.length) {throw new HttpError(403, "CONTACT_REQUIRED", "a verified phone and email are required to apply", { missing });}
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "id"]);
  const documentIds = idList(body.documentIds, "documentIds");
  const sourceIds = idList(body.sourceIds, "sourceIds");
  const [docs, sources, existing] = await Promise.all([
    documentIds.length ? query(ctx.deps.query,
      `SELECT DISTINCT ON (d.id) d.id, d.title, v.content FROM documents d
       JOIN document_versions v ON v.document_id = d.id
       WHERE d.user_id = $1 AND d.status <> 'ARCHIVED' AND d.id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)
       ORDER BY d.id, v.number DESC, v.created_at DESC, v.id DESC`,
      [ctx.user.id, JSON.stringify(documentIds)]) : null,
    sourceIds.length ? query(ctx.deps.query,
      "SELECT id, original_removed, (text_quality = 'UNKNOWN' AND origin = 'UPLOAD' AND created_at > $3::timestamptz - interval '2 minutes') AS unchecked FROM sources WHERE user_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)",
      [ctx.user.id, JSON.stringify(sourceIds), ctx.now.toISOString()]) : null,
    existingApplication(ctx, id),
  ]);
  const owned = new Map((docs?.rows ?? []).map((row) => [String(row.id), row]));
  if (documentIds.some((docId) => !owned.has(docId))) {throw notFound();}
  const ownedSources = new Set((sources?.rows ?? []).map((row) => String(row.id)));
  if (sourceIds.some((sourceId) => !ownedSources.has(sourceId))) {throw notFound();}
  if (existing) {return data(201, applicationDto(notWithdrawn(existing, language)), ctx.rid);}
  // After the search for the application: whoever applied in time still gets that answer.
  if (asBool(posting.too_late)) {throw deadlinePassed(language);}
  refuseUncheckedFiles(sources?.rows ?? [], language);
  const consent = applyConsentOf(body.companyConsent, ctx.env, id, language);
  const fields = searchFields(`${String(posting.title)} ${String(posting.company)}`);
  const now = ctx.now.toISOString();
  const jobId = crypto.randomUUID();
  const applicationId = crypto.randomUUID();
  const snapshots = documentIds.map((docId) => {
    const doc = owned.get(docId);
    if (!doc) {throw notFound();}
    return { document_id: docId, title: String(doc.title ?? ""), content: snapshotText(doc.content) };
  });
  let created: Row | null;
  const applyParams = [
    jobId, ctx.user.id, id, posting.company, posting.title, posting.description, JSON.stringify(jsonList(posting.requirements)),
    posting.deadline, now, fields.choseong, fields.jamo, applicationId,
    JSON.stringify({ postingId: id, documentIds }), JSON.stringify(snapshots), JSON.stringify(sourceIds), consent,
  ];
  // The user row is locked first: a second apply waits there, and its write then sees the application of the first.
  const inTransaction = ctx.deps.transaction ?? (<T,>(work: (q: Query) => Promise<T>): Promise<T> => work(ctx.deps.query));
  const runApply = async (sql: string): Promise<Row | null> => {
    try {
      return await inTransaction(async (q) => {
        await boundTransaction(q, "3s");
        await lockOwner(q, "PERSONAL", ctx.user.id);
        return one(q, sql, applyParams);
      });
    } catch (error) {
      if (isUnique(error)) {return null;}
      // Nothing was written; the client retries.
      if (isLockTimeout(error)) {throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: 1 });}
      throw error;
    }
  };
  const tier: ApplyTier = { calendar: true, stamp: true, snapshot: true };
  for (;;) {
    try {
      created = await runApply(applySql(tier));
      break;
    } catch (error) {
      if (!isUndefinedColumn(error)) {throw error;}
      if (tier.calendar && namesUndefinedColumn(error, "posting_id")) {tier.calendar = false;}
      else if (tier.snapshot && namesUndefinedColumn(error, "applicant_snapshot")) {tier.snapshot = false;}
      else if (tier.stamp || tier.snapshot) {tier.stamp = false; tier.snapshot = false;}
      else {throw error;}
    }
  }
  if (!created) {
    // A concurrent apply for the same posting won; answer with its application.
    const winner = await existingApplication(ctx, id);
    if (!winner) {
      // The write takes the same condition: the deadline passed or moved since the check.
      const late = await one(ctx.deps.query, `SELECT 1 AS late FROM job_postings p WHERE p.id = $1 AND NOT ${takesApplication("$2", "$3", "$1")}`,
        [id, now, ctx.user.id]);
      throw late ? deadlinePassed(language) : new HttpError(500, "INTERNAL", "internal error");
    }
    return data(201, applicationDto(notWithdrawn(winner, language)), ctx.rid);
  }
  await enqueueIngest(ctx, { jobId });
  return data(201, applicationDto({
    id: applicationId, revision: 1, job_id: jobId, posting_id: id, source_url: null, company: posting.company, title: posting.title,
    stage: "APPLIED", notes: "", applied_at: now, next_action_at: null, imported: false, created_at: now, updated_at: now,
    stage_entered_at: { APPLIED: now }, sent_to_company: true, company_consent_version: consent, company_consented_at: consent ? now : null,
  }), ctx.rid);
}

const expectedRevisionOf = (body: JsonObject): number => {
  if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision)) {
    throw fieldError("expectedRevision", "invalid expectedRevision");
  }
  return body.expectedRevision;
};

const revisionConflict = (currentRevision: number): HttpError =>
  new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision });

const postingClosed = (): HttpError =>
  new HttpError(409, "INVALID_TRANSITION", "posting is closed", { reason: "POSTING_CLOSED" });

const POSTING_RETURNING = `id, company, title, job_category, image_key, skills, career_min, career_max, location, employment_type, deadline, source_url, created_at, revision, preferred, closed_at, is_sample, description, requirements, work_conditions, status`;

const DRAFT_SOURCE_RETURNING = "to_jsonb(job_postings) ->> 'draft_source' AS draft_source";

const patchPosting = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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
  const updated = await one(ctx.deps.query,
    `UPDATE job_postings SET company = $3, title = $4, job_category = $5, career_min = $6, career_max = $7, location = $8, employment_type = $9, description = $10, requirements = $11::jsonb, work_conditions = $12::jsonb, skills = $13::jsonb, preferred = $14::jsonb, image_key = $15, source_url = $16, deadline = $17, search_text = $18, search_choseong = $19, search_jamo = $20, status = $22, revision = revision + 1
     WHERE id = $1 AND company_id = $2 AND revision = $21
     RETURNING ${POSTING_RETURNING}, ${APPLICANT_COUNT_RETURNING}, ${DRAFT_SOURCE_RETURNING}`,
    [id, company.id, next.company, next.title, next.job_category, careerMin, careerMax, next.location, next.employment_type, next.description,
      JSON.stringify(jsonList(next.requirements)), JSON.stringify(jsonObject(next.work_conditions)), JSON.stringify(jsonList(next.skills)), JSON.stringify(jsonList(next.preferred)),
      next.image_key ?? null, next.source_url ?? null, next.deadline ?? null, fields.text, fields.choseong, fields.jamo, expected, next.status ?? "OPEN"]);
  if (!updated) {
    const again = await one(ctx.deps.query, "SELECT revision FROM job_postings WHERE id = $1 AND company_id = $2", [id, company.id]);
    if (!again) {throw notFound();}
    throw revisionConflict(Number(again.revision));
  }
  ctx.deps.cache?.clear();
  return data(200, postingDto({ ...updated, bookmarked: false, applied: false }, true, true), ctx.rid);
};

const closePosting = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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

const listCompanyPostings = async (ctx: Ctx): Promise<Response> => {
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

const requirePostingMember = async (ctx: Ctx, postingId: string): Promise<Row> => {
  const row = await one(ctx.deps.query,
    "SELECT p.id, p.closed_at FROM job_postings p JOIN company_members m ON m.company_id = p.company_id AND m.user_id = $2 WHERE p.id = $1",
    [postingId, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

const postingApplicantCounts = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  await requirePostingMember(ctx, id);
  const row = await one(ctx.deps.query,
    `SELECT count(*) FILTER (WHERE a.stage = 'APPLIED')::int AS applied,
            count(*) FILTER (WHERE a.stage = 'SCREENING')::int AS screening,
            count(*) FILTER (WHERE a.stage = 'INTERVIEW')::int AS interview,
            count(*) FILTER (WHERE a.stage = 'OFFER')::int AS offer,
            count(*) FILTER (WHERE a.stage = 'REJECTED')::int AS rejected
     FROM applications a
     JOIN jobs j ON j.id = a.job_id
     WHERE j.source_posting_id = $1 AND ${sentByApply("a")}`,
    [id]);
  const applied = Number(row?.applied ?? 0);
  const screening = Number(row?.screening ?? 0);
  const interview = Number(row?.interview ?? 0);
  const offer = Number(row?.offer ?? 0);
  const rejected = Number(row?.rejected ?? 0);
  return data(200, {
    total: applied + screening + interview + offer + rejected,
    applied,
    screening,
    interview,
    offer,
    rejected,
  }, ctx.rid);
};

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const APPLICANT_SQL = `SELECT a.id, a.user_id, a.revision, a.job_id, a.company, a.title, a.stage, a.notes, a.applied_at, a.next_action_at, a.imported, a.created_at, a.updated_at,
  (to_jsonb(a) -> 'applicant_snapshot') AS applicant_snapshot
  FROM applications a JOIN jobs j ON j.id = a.job_id
  WHERE a.id = $1 AND j.source_posting_id = $2 AND ${sentByApply("a")}`;

const loadApplicant = async (ctx: Ctx, postingId: string, applicationId: string): Promise<Row> => {
  const row = await one(ctx.deps.query, APPLICANT_SQL, [applicationId, postingId]);
  if (!row) {throw notFound();}
  return row;
};

const documentsSql = (withFiles: boolean): string => {
  const files = withFiles
    ? `UNION ALL SELECT f.file_name, f.page_count, f.created_at, f.id,
        CASE WHEN lower(f.mime_type) LIKE 'application/pdf%' THEN 'PDF' ELSE 'FILE' END FROM application_files f WHERE f.application_id = a.id`
    : "";
  return `COALESCE((
    SELECT json_agg(json_build_object('title', d.title, 'pages', d.pages, 'kind', d.kind) ORDER BY d.created_at, d.id)
    FROM (
      SELECT s.title, NULL::int AS pages, s.created_at, s.id,
        CASE WHEN EXISTS (SELECT 1 FROM documents dd WHERE dd.id = s.document_id AND dd.kind = 'HUB_PROFILE') THEN 'PROFILE' END AS kind
        FROM application_snapshots s WHERE s.application_id = a.id
      ${files}
    ) d
  ), '[]'::json)`;
};

const listApplicants = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const postingId = requireUuid(idRaw, "id");
  await requirePostingMember(ctx, postingId);
  const stage = ctx.url.searchParams.get("stage");
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [postingId];
  let sql = `SELECT a.id, a.revision, a.stage, a.applied_at, (to_jsonb(a) ->> 'company_seen_at') IS NULL AS is_new, u.display_name, pr.headline, pr.job_category, pr.tenure_years,
    ${documentsSql(true)} AS documents
    FROM applications a
    JOIN jobs j ON j.id = a.job_id
    JOIN users u ON u.id = a.user_id
    LEFT JOIN profiles pr ON pr.user_id = a.user_id
    WHERE j.source_posting_id = $1 AND ${sentByApply("a")}`;
  if (stage) {
    params.push(stage);
    sql += ` AND a.stage = $${params.length}`;
  }
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (a.applied_at, a.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY a.applied_at DESC, a.id DESC LIMIT $${params.length}`;
  let rows;
  try {
    rows = await query(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
    rows = await query(ctx.deps.query, sql.replace(documentsSql(true), documentsSql(false)), params);
  }
  const mapped = rows.rows.map((row) => ({
    item: {
      applicationId: String(row.id),
      revision: Number(row.revision),
      applicant: {
        displayName: String(row.display_name ?? ""),
        headline: row.headline === null || row.headline === undefined ? null : String(row.headline),
        jobCategory: row.job_category === null || row.job_category === undefined ? null : String(row.job_category),
        tenureYears: (row.tenure_years === null || row.tenure_years === undefined) || row.tenure_years === "" ? null : Number(row.tenure_years),
        avatarUrl: null, // the privacy policy gives a company no applicant photo or phone number
      },
      documents: documentPages(row.documents),
      documentKinds: documentKinds(row.documents),
      stage: String(row.stage ?? ""),
      appliedAt: ts(row.applied_at) ?? "",
      isNew: asBool(row.is_new),
    },
    createdAt: row.applied_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
};

const documentRows = (value: unknown): Array<Row> => {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw)) {return [];}
  return raw.map((item: unknown) => (isRow(item) ? item : {}));
};

const documentPages = (value: unknown): Array<{ title: string; pages: number | null }> =>
  documentRows(value).map((row) => {
    const pages = (row.pages === null || row.pages === undefined) || row.pages === "" ? null : Number(row.pages);
    return { title: String(row.title ?? ""), pages: pages !== null && pages !== undefined && Number.isFinite(pages) ? pages : null };
  });

const DOCUMENT_KINDS = ["PROFILE", "PDF", "FILE"];

const documentKinds = (value: unknown): Array<string> => {
  const present = new Set(documentRows(value).map((row) => String(row.kind ?? "")));
  return DOCUMENT_KINDS.filter((kind) => present.has(kind));
};

const strings = (value: unknown): Array<string> => (Array.isArray(value) ? value.map(String) : []);
const textOr = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

const reviewDto = (row: Row | null) => {
  if (!row) {return null;}
  const report = objectOf(row.report) ?? {};
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    createdAt: ts(row.created_at),
    summary: String(report.summary ?? ""),
    matches: jsonList(report.matches).map((raw) => {
      const m = objectOf(raw) ?? {};
      return { requirement: String(m.requirement ?? ""), status: String(m.status ?? "MISSING"), evidence: textOr(m.evidence) };
    }),
    flags: jsonList(report.flags).map((raw) => {
      const f = objectOf(raw) ?? {};
      return { title: String(f.title ?? ""), level: String(f.level ?? "UNKNOWN"), reason: String(f.reason ?? ""), quote: textOr(f.quote) };
    }),
  };
};

const kitDto = (row: Row | null) => {
  if (!row) {return null;}
  const kit = objectOf(row.kit) ?? {};
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    createdAt: ts(row.created_at),
    questions: jsonList(kit.questions).map((raw) => {
      const q = objectOf(raw) ?? {};
      return {
        text: String(q.text ?? ""), verify: String(q.verify ?? ""),
        goodSignals: strings(q.good_signals), cautionSignals: strings(q.caution_signals), fromFlag: textOr(q.from_flag),
      };
    }),
  };
};

const latestOf = async (ctx: Ctx, table: "employer_reviews" | "employer_interview_kits", column: "report" | "kit", postingId: string, applicationId: string): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query,
      `SELECT id, conversation_id, ${column}, created_at FROM ${table}
       WHERE application_id = $1 AND company_id = (SELECT company_id FROM job_postings WHERE id = $2)
       ORDER BY created_at DESC LIMIT 1`,
      [applicationId, postingId]);
  } catch (error) {
    if (isMissingRelation(error)) {return null;}
    throw error;
  }
};

const getApplicant = async (ctx: Ctx, postingRaw: string, applicationRaw: string): Promise<Response> => {
  const postingId = requireUuid(postingRaw, "id");
  const applicationId = requireUuid(applicationRaw, "applicationId");
  await requirePostingMember(ctx, postingId);
  const application = await loadApplicant(ctx, postingId, applicationId);
  const markSeen = async (): Promise<void> => {
    try {
      await query(ctx.deps.query,
        "UPDATE applications SET company_seen_at = $2 WHERE id = $1 AND (to_jsonb(applications) ->> 'company_seen_at') IS NULL",
        [applicationId, ctx.now.toISOString()]);
    } catch (error) {
      if (!isUndefinedColumn(error) && !isMissingRelation(error)) {throw error;}
    }
  };
  const [, documents, files, person, review, kit] = await Promise.all([
    markSeen(),
    snapshotDocuments(ctx, applicationId),
    applicationFiles(ctx, applicationId),
    one(ctx.deps.query,
      `SELECT u.display_name, u.contact_email AS email, p.headline, p.job_category, p.tenure_years, p.careers, p.skills,
         (p.user_id IS NOT NULL AND COALESCE(s.profile_public, true) AND ${NOT_DELETING}) AS hub_public
       FROM users u LEFT JOIN profiles p ON p.user_id = u.id LEFT JOIN user_settings s ON s.user_id = u.id WHERE u.id = $1`,
      [String(application.user_id)]),
    latestOf(ctx, "employer_reviews", "report", postingId, applicationId),
    latestOf(ctx, "employer_interview_kits", "kit", postingId, applicationId),
  ]);
  const snap = objectOf(application.applicant_snapshot);
  const submitted = snap !== null && snap !== undefined;
  return data(200, {
    application: companyApplicationDto(application),
    documents: documents.map(({ id, title, content }) => ({ id, title, content })),
    files,
    applicant: {
      displayName: String(person?.display_name ?? ""),
      email: person?.email === null || person?.email === undefined ? "" : String(person.email),
      phone: null,
      headline: submitted ? (snap.headline === null || snap.headline === undefined ? "" : String(snap.headline)) : (person?.headline === null || person?.headline === undefined ? "" : String(person.headline)),
      jobCategory: submitted ? textOrNull(snap.jobCategory) : textOrNull(person?.job_category),
      tenureYears: submitted ? tenureOf(snap.tenureYears) : tenureOf(person?.tenure_years),
      careers: jsonList(submitted ? snap.careers : person?.careers),
      skills: jsonList(submitted ? snap.skills : person?.skills).map(String),
      hubProfileId: asBool(person?.hub_public) ? String(application.user_id) : null,
      profileSource: submitted ? "SUBMITTED" : "CURRENT",
      capturedAt: submitted ? ts(snap.capturedAt) : null,
    },
    aiReview: reviewDto(review),
    interviewKit: kitDto(kit),
  }, ctx.rid);
};

const streamApplicationFile = async (ctx: Ctx, postingRaw: string, applicationRaw: string, fileRaw: string): Promise<Response> => {
  const postingId = requireUuid(postingRaw, "id");
  const applicationId = requireUuid(applicationRaw, "applicationId");
  const fileId = requireUuid(fileRaw, "fileId");
  await requirePostingMember(ctx, postingId);
  const row = await one(ctx.deps.query,
    `SELECT f.file_name, f.mime_type, f.object_key
     FROM application_files f
     JOIN applications a ON a.id = f.application_id
     JOIN jobs j ON j.id = a.job_id
     WHERE f.id = $1 AND f.application_id = $2 AND j.source_posting_id = $3 AND ${sentByApply("a")}`,
    [fileId, applicationId, postingId]);
  return storedFileResponse(ctx, row);
};

const patchApplicant = async (ctx: Ctx, postingRaw: string, applicationRaw: string): Promise<Response> => {
  const postingId = requireUuid(postingRaw, "id");
  const applicationId = requireUuid(applicationRaw, "applicationId");
  const body = await readObject(ctx.request);
  if (typeof body.stage !== "string" || !EMPLOYER_STAGES.has(body.stage)) {
    throw unprocessable("stage", "unsupported stage");
  }
  const expected = body.expectedRevision === undefined ? null : expectedRevisionOf(body);
  const posting = await requirePostingMember(ctx, postingId);
  const current = await loadApplicant(ctx, postingId, applicationId);
  if (expected !== null && Number(current.revision) !== expected) {throw revisionConflict(Number(current.revision));}
  if (String(current.stage) === body.stage) {return data(200, companyApplicationDto(current), ctx.rid);}
  if (TERMINAL_STAGES.has(String(current.stage))) {
    throw new HttpError(409, "INVALID_TRANSITION", "terminal stage");
  }
  const isClosed = posting.closed_at !== null && posting.closed_at !== undefined;
  if (isClosed && !TERMINAL_STAGES.has(body.stage)) {
    throw postingClosed();
  }
  const now = ctx.now.toISOString();
  // The posting may close between the check above and this write; only a terminal stage may land on a closed posting.
  const closedGuard = TERMINAL_STAGES.has(body.stage) ? null : postingId;
  const applicantParams = [applicationId, String(current.user_id), body.stage, now, expected, closedGuard];
  let updated: Row | null;
  try {
    updated = await one(ctx.deps.query,
      `UPDATE applications SET stage = $3, revision = revision + 1, updated_at = $4,
       stage_entered_at = COALESCE(stage_entered_at, '{}'::jsonb) || CASE WHEN COALESCE(stage_entered_at, '{}'::jsonb) ? $3 THEN '{}'::jsonb ELSE jsonb_build_object($3, $4::timestamptz) END
       WHERE id = $1 AND user_id = $2 AND ($5::bigint IS NULL OR revision = $5) AND stage NOT IN ('ACCEPTED','REJECTED','WITHDRAWN')
         AND ($6::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM job_postings WHERE id = $6 AND closed_at IS NOT NULL))
       RETURNING id, revision, job_id, company, title, stage, notes, applied_at, next_action_at, imported, created_at, updated_at`,
      applicantParams);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    updated = await one(ctx.deps.query,
      `UPDATE applications SET stage = $3, revision = revision + 1, updated_at = $4
       WHERE id = $1 AND user_id = $2 AND ($5::bigint IS NULL OR revision = $5) AND stage NOT IN ('ACCEPTED','REJECTED','WITHDRAWN')
         AND ($6::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM job_postings WHERE id = $6 AND closed_at IS NOT NULL))
       RETURNING id, revision, job_id, company, title, stage, notes, applied_at, next_action_at, imported, created_at, updated_at`,
      applicantParams);
  }
  if (!updated && closedGuard !== null) {
    const again = await requirePostingMember(ctx, postingId);
    if (again.closed_at !== null && again.closed_at !== undefined) {throw postingClosed();}
  }
  if (!updated) {
    // The applicant may withdraw between the read above and this write; that decision stays.
    const latest = await loadApplicant(ctx, postingId, applicationId);
    if (TERMINAL_STAGES.has(String(latest.stage))) {throw new HttpError(409, "INVALID_TRANSITION", "terminal stage");}
  }
  if (!updated && expected !== null) {throw revisionConflict(Number((await loadApplicant(ctx, postingId, applicationId)).revision));}
  if (!updated) {throw notFound();}
  await notify(ctx, String(current.user_id), "APPLICATION_STAGE", "지원 상태가 바뀌었어요", "", { kind: "activity", id: applicationId });
  return data(200, companyApplicationDto(updated), ctx.rid);
};

export const dispatchPostings = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (method === "GET" && path === "/api/v1/postings") {return listPostings(ctx);}
  if (method === "POST" && path === "/api/v1/postings") {return createPosting(ctx);}
  if (method === "GET" && path === "/api/v1/postings/facets") {return listPostingFacets(ctx);}
  if (method === "GET" && path === "/api/v1/skills") {return listSkills(ctx);}
  if (method === "GET" && path === "/api/v1/postings/locations") {return listPostingLocations(ctx);}
  const bookmark = path.match(/^\/api\/v1\/postings\/([^/]+)\/bookmark$/);
  if (bookmark && method === "POST") {return bookmarkPosting(ctx, bookmark[1]);}
  if (bookmark && method === "DELETE") {return unbookmarkPosting(ctx, bookmark[1]);}
  const apply = path.match(/^\/api\/v1\/postings\/([^/]+)\/apply$/);
  if (apply && method === "POST") {return applyPosting(ctx, apply[1]);}
  if (method === "GET" && path === "/api/v1/companies/me/postings") {return listCompanyPostings(ctx);}
  const close = path.match(/^\/api\/v1\/postings\/([^/]+)\/close$/);
  if (close && method === "POST") {return closePosting(ctx, close[1]);}
  const file = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants\/([^/]+)\/files\/([^/]+)$/);
  if (file && method === "GET") {return streamApplicationFile(ctx, file[1], file[2], file[3]);}
  const applicant = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants\/([^/]+)$/);
  if (applicant && method === "GET") {return getApplicant(ctx, applicant[1], applicant[2]);}
  if (applicant && method === "PATCH") {return patchApplicant(ctx, applicant[1], applicant[2]);}
  const applicants = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants$/);
  if (applicants && method === "GET") {return listApplicants(ctx, applicants[1]);}
  const counts = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicant-counts$/);
  if (counts && method === "GET") {return postingApplicantCounts(ctx, counts[1]);}
  const posting = path.match(/^\/api\/v1\/postings\/([^/]+)$/);
  if (posting && method === "GET") {return getPosting(ctx, posting[1]);}
  if (posting && method === "PATCH") {return patchPosting(ctx, posting[1]);}
  return null;
};
