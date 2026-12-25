import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import {
  HttpError, asBool, data, jsonList, pageBody, requireUuid,
} from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import {
  applicationFiles, objectOf, snapshotDocuments, storedFileResponse, tenureOf, textOrNull,
} from "./application-copy.ts";
import {
  sentByApply,
  unprocessable,
  notFound,
  readObject,
  NOT_DELETING,
  notify,
} from "./recruiting-shared.ts";
import { bookmarkPosting, unbookmarkPosting, applicationDto, applyPosting } from "./posting-apply.ts";
import type { Row } from "./posting-apply.ts";
import {
  createPosting, expectedRevisionOf, revisionConflict, patchPosting, closePosting, listCompanyPostings,
} from "./posting-edit.ts";
import { listPostings, listPostingLocations, listSkills, listPostingFacets, getPosting } from "./posting-lists.ts";

const EMPLOYER_STAGES = new Set(["SCREENING", "INTERVIEW", "OFFER", "REJECTED"]);

const TERMINAL_STAGES = new Set(["ACCEPTED", "REJECTED", "WITHDRAWN"]);

const companyApplicationDto = (row: Row) => {
  // notes, nextActionAt and fitScore are the applicant's own tracking: never the company's.
  const { postingId: _postingId, sourceUrl: _sourceUrl, notes: _notes, stageEnteredAt: _stageEnteredAt, nextActionAt: _nextActionAt, fitScore: _fitScore, companyConsent: _companyConsent, sentToCompany: _sentToCompany, ...dto } = applicationDto(row);
  return dto;
};

const postingClosed = (): HttpError =>
  new HttpError(409, "INVALID_TRANSITION", "posting is closed", { reason: "POSTING_CLOSED" });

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
