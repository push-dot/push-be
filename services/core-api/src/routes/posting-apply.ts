import { isLockTimeout, isUndefinedColumn, isUnique, namesUndefinedColumn, one, query, withCalendar } from "../db.ts";
import type { Query } from "../db.ts";
import { boundTransaction } from "../billing/credits.ts";
import { applyConsentOf } from "../apply-consent.ts";
import { missingContact } from "./contact.ts";
import { enqueueIngestAfterSave } from "../jobs/ingest.ts";
import { searchFields } from "../hangul.ts";
import { HttpError, asBool, data, fieldError, jsonList, noContent, requireUuid } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { stageEnteredAt } from "./applications-shared.ts";
import { snapshotText } from "./application-copy.ts";
import { DEADLINE_EVENT_COLS, ON_DEADLINE_EVENT, deadlineEventSelect } from "./calendar.ts";
import {
  sentByApply, sentToCompany, notFound, readObject, rejectFields, openableUrl, openClause, deadlineOpen,
  withPublicStatus,
} from "./recruiting-shared.ts";
import { langOf } from "../reply-lang.ts";
import { fileNotChecked } from "../upload-rules.ts";

async function requireOpenPosting(ctx: Ctx, idRaw: string): Promise<string> {
  const id = requireUuid(idRaw, "id");
  const row = await withPublicStatus((withStatus) => one(ctx.deps.query,
    `SELECT p.id FROM job_postings p WHERE p.id = $1 AND ${openClause(withStatus)}`,
    [id]));
  if (!row) {throw notFound();}
  return id;
}

const BOOKMARK_INSERT = "INSERT INTO bookmarks (user_id, posting_id, created_at) VALUES ($1,$2,$3::timestamptz) ON CONFLICT (user_id, posting_id) DO NOTHING";

// FOR SHARE: a save waits for a deadline change in progress and takes the new day.
const bookmarkSql = (calendar: boolean): string => calendar ? `WITH bk AS (${BOOKMARK_INSERT})
  INSERT INTO calendar_events (${DEADLINE_EVENT_COLS})
  ${deadlineEventSelect("$1::uuid", "NULL::uuid", "$3::timestamptz")}
  FROM job_postings p WHERE p.id = $2 AND p.deadline >= ($3::timestamptz AT TIME ZONE 'Asia/Seoul')::date FOR SHARE OF p
  ${ON_DEADLINE_EVENT} DO NOTHING` : BOOKMARK_INSERT;

const unbookmarkSql = (calendar: boolean): string => calendar
  ? `WITH bk AS (DELETE FROM bookmarks WHERE user_id = $1 AND posting_id = $2)
  DELETE FROM calendar_events WHERE user_id = $1 AND posting_id = $2 AND application_id IS NULL`
  : "DELETE FROM bookmarks WHERE user_id = $1 AND posting_id = $2";

export async function bookmarkPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = await requireOpenPosting(ctx, idRaw);
  await withCalendar((calendar) => query(ctx.deps.query, bookmarkSql(calendar), [ctx.user.id, id, ctx.now.toISOString()]));
  return noContent(ctx.rid);
}

export async function unbookmarkPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query, "SELECT id FROM job_postings WHERE id = $1", [id]);
  if (!row) {throw notFound();}
  await withCalendar((calendar) => query(ctx.deps.query, unbookmarkSql(calendar), [ctx.user.id, id]));
  return noContent(ctx.rid);
}

export function applicationDto(row: Row) {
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

const applySql = ({ calendar, stamp, snapshot }: ApplyTier, withStatus: boolean): string => `WITH job AS (
    INSERT INTO jobs (id, user_id, revision, company, title, source_kind, source_url, source_text, requirements, preferred, keywords, risks, deadline, language, archived, created_at, updated_at, source_posting_id, search_choseong, search_jamo)
    SELECT $1, $2, 1, $4, $5, 'TEXT', NULL, $6, $7::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $8, '', false, $9, $9, $3, $10, $11
    WHERE NOT EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id WHERE a.user_id = $2 AND j.source_posting_id = $3)
      AND EXISTS (SELECT 1 FROM job_postings p WHERE p.id = $3 AND ${takesApplication("$9", "$2", "$3")} AND ${openClause(withStatus)})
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
    FROM app JOIN job_postings p ON p.id = $3 WHERE p.deadline IS NOT NULL FOR SHARE OF p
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

/** A file whose original is gone is not sent to a company, nor one that nobody has looked into yet. */
const refuseUncheckedFiles = (files: Array<Row>, language: string): void => {
  const refused = files.find((file) => file.original_removed) ?? files.find((file) => asBool(file.unchecked));
  if (!refused) {return;}
  const details = { sourceId: String(refused.id) };
  if (refused.original_removed === "HOLDS_FILES") {
    throw new HttpError(409, "FILE_ORIGINAL_REMOVED", language === "en"
      ? "We deleted the original file because it had another file inside it. Please upload a file without one."
      : "파일 안에 다른 파일이 들어 있어서 원본을 지웠어요. 그 파일을 빼고 다시 올려 주세요.", details);
  }
  if (refused.original_removed) {
    throw new HttpError(409, "FILE_ORIGINAL_REMOVED", language === "en"
      ? "This file can't be sent because a sensitive number like a resident registration number was hidden in it. Please upload a file without the number."
      : "주민등록번호 같은 민감한 번호를 가린 파일이라 지원서에 넣을 수 없어요. 번호가 없는 파일을 올려 주세요.", details);
  }
  throw fileNotChecked(language, details.sourceId);
};

/** An application that was withdrawn is final: applying again stores nothing. */
const notWithdrawn = (application: Row, language: string): Row => {
  if (application.stage !== "WITHDRAWN") {return application;}
  throw new HttpError(409, "APPLICATION_WITHDRAWN", language === "en"
    ? "You withdrew your application, so you can't apply to this posting again." : "지원을 취소한 공고라서 다시 지원할 수 없어요.");
};

export async function applyPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const language = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  let hasStatus = true;
  const posting = await withPublicStatus((withStatus) => one(ctx.deps.query,
    `SELECT p.company, p.title, p.description, p.requirements, p.deadline, p.is_sample, NOT ${takesApplication("$2", "$3", "$1")} AS too_late
     FROM job_postings p WHERE p.id = $1 AND ${openClause(hasStatus = withStatus)}`,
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
      "SELECT id, original_removed, (text_quality = 'UNKNOWN' AND origin = 'UPLOAD') AS unchecked FROM sources WHERE user_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)",
      [ctx.user.id, JSON.stringify(sourceIds)]) : null,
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
        // Locks the row as lockOwner does. A deletion that committed after this request signed in shows here.
        const owner = await one(q, "SELECT deletion_requested_at FROM users WHERE id = $1 FOR NO KEY UPDATE", [ctx.user.id]);
        if (owner?.deletion_requested_at) {
          throw new HttpError(401, "UNAUTHENTICATED", "sign in again");
        }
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
      created = await runApply(applySql(tier, hasStatus));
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
      // The write takes the same conditions: the posting closed or went, or its deadline passed or moved, since the check.
      const left = await one(ctx.deps.query, `SELECT NOT ${takesApplication("$2", "$3", "$1")} AS late FROM job_postings p WHERE p.id = $1 AND ${openClause(hasStatus)}`,
        [id, now, ctx.user.id]);
      if (!left) {throw notFound();}
      throw asBool(left.late) ? deadlinePassed(language) : new HttpError(500, "INTERNAL", "internal error");
    }
    return data(201, applicationDto(notWithdrawn(winner, language)), ctx.rid);
  }
  await enqueueIngestAfterSave(ctx, { jobId });
  return data(201, applicationDto({
    id: applicationId, revision: 1, job_id: jobId, posting_id: id, source_url: null, company: posting.company, title: posting.title,
    stage: "APPLIED", notes: "", applied_at: now, next_action_at: null, imported: false, created_at: now, updated_at: now,
    stage_entered_at: { APPLIED: now }, sent_to_company: true, company_consent_version: consent, company_consented_at: consent ? now : null,
  }), ctx.rid);
}

export type Row = NonNullable<Awaited<ReturnType<typeof one>>>;
