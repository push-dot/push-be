import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import type { QueryResult } from "../db.ts";
import { queryForms } from "../hangul.ts";
import { codePoints, data, fieldError, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult } from "../page.ts";
import type { Ctx } from "../types.ts";
import {
  applicationFlags, sentByApply, JOB_CATEGORIES, GUEST_ID, unprocessable, notFound, splitList, enumList, pushArray,
  anyOf, postingDto, POSTING_COLS, openClause, liveClause, afterResponse, koreanDay, withPublicStatus, countWhere,
  relevance, searchSortMode, assertSearchCursor, stampSearchCursor,
} from "./recruiting-shared.ts";

export const EMPLOYMENT = new Set(["full_time", "contract", "intern", "freelance", "dispatch"]);

export const DRAFT_SOURCE_COL = "to_jsonb(p) ->> 'draft_source' AS draft_source";

const CAREER_YEARS = new Set(["0", "1-3", "4-6", "7-9", "10+"]);

const CAREER_BUCKETS: Array<{ id: string; alias: string; where: string }> = [
  { id: "0", alias: "career_0", where: "p.career_min = 0" },
  { id: "1-3", alias: "career_1_3", where: "p.career_min <= 3 AND COALESCE(p.career_max, 99) >= 1" },
  { id: "4-6", alias: "career_4_6", where: "p.career_min <= 6 AND COALESCE(p.career_max, 99) >= 4" },
  { id: "7-9", alias: "career_7_9", where: "p.career_min <= 9 AND COALESCE(p.career_max, 99) >= 7" },
  { id: "10+", alias: "career_10", where: "COALESCE(p.career_max, p.career_min) >= 10" },
];

function plainList(url: URL, name: string, maxLen: number, field: string): Array<string> {
  const values = splitList(url, name);
  for (const value of values) {
    if (codePoints(value) > maxLen) {throw fieldError(field, "too long");}
  }
  return values;
}

// Counts, facets and skill tallies read the same rows for every caller; $1 is only a placeholder, so the key leaves it out.
// A free-text search is as varied as its text and is never cached. An employer reads them as they are now.
const sharedRows = (ctx: Ctx, sql: string, params: Array<unknown>): Promise<QueryResult> => {
  const run = (): Promise<QueryResult> => query(ctx.deps.query, sql, params);
  if (!ctx.deps.cache || ctx.user.accountType === "EMPLOYER" || ctx.url.searchParams.get("q")) {return run();}
  return ctx.deps.cache.get(`${sql}\u0000${JSON.stringify(params.slice(1))}`, ctx.now.getTime(), run);
};

function appendPostingFilters(
  sql: string,
  params: Array<unknown>,
  url: URL,
  withLocation: boolean,
  skip: { category?: boolean; career?: boolean; skills?: boolean; employment?: boolean } = {},
): string {
  const q = url.searchParams.get("q") || "";
  if (q) {
    if (codePoints(q) > 200) {throw fieldError("q", "must be at most 200 characters");}
    const forms = queryForms(q);
    params.push(forms.raw, forms.choseong, forms.jamo, forms.hangul, forms.hangulJamo);
    const raw = params.length - 4;
    const cho = params.length - 3;
    const jamo = params.length - 2;
    const hangul = params.length - 1;
    const hangulJamo = params.length;
    sql += ` AND (
      p.title ILIKE '%' || $${raw} || '%' ESCAPE '\\' OR p.company ILIKE '%' || $${raw} || '%' ESCAPE '\\'
      OR ($${cho} <> '' AND p.search_choseong LIKE '%' || $${cho} || '%' ESCAPE '\\')
      OR ($${jamo} <> '' AND p.search_jamo LIKE $${jamo} || '%' ESCAPE '\\')
      OR ($${hangul} <> '' AND (
        p.title ILIKE '%' || $${hangul} || '%' ESCAPE '\\' OR p.company ILIKE '%' || $${hangul} || '%' ESCAPE '\\'
        OR p.search_jamo LIKE $${hangulJamo} || '%' ESCAPE '\\'
      ))
    )`;
  }
  const categories = enumList(url, "category", JOB_CATEGORIES, "category");
  if (categories.length && !skip.category) {
    const i = pushArray(params, categories);
    sql += ` AND p.job_category = ANY(${anyOf(i)})`;
  }
  const skills = plainList(url, "skills", 40, "skills");
  if (skills.length && !skip.skills) {
    const i = pushArray(params, skills);
    sql += ` AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.skills) sk WHERE sk = ANY(${anyOf(i)}))`;
  }
  const years = enumList(url, "careerYears", CAREER_YEARS, "careerYears");
  if (years.length && !skip.career) {
    const i = pushArray(params, years);
    const arr = anyOf(i);
    const overlap = CAREER_BUCKETS.map((bucket) => `('${bucket.id}' = ANY(${arr}) AND (${bucket.where}))`).join(" OR ");
    sql += ` AND (${overlap})`;
  }
  if (withLocation) {
    const locations = plainList(url, "location", 80, "location");
    if (locations.length) {
      const i = pushArray(params, locations);
      sql += ` AND EXISTS (
        SELECT 1 FROM unnest(${anyOf(i)}) loc
        WHERE p.location = loc OR (loc <> '원격' AND p.location LIKE loc || ' %')
      )`;
    }
  }
  const employment = enumList(url, "employmentType", EMPLOYMENT, "employmentType");
  if (employment.length && !skip.employment) {
    const i = pushArray(params, employment);
    sql += ` AND p.employment_type = ANY(${anyOf(i)})`;
  }
  return sql;
}

export function postingFlags(userParam: string): string {
  return `EXISTS (SELECT 1 FROM bookmarks b WHERE b.user_id = ${userParam} AND b.posting_id = p.id) AS bookmarked,
    ${applicationFlags(userParam)}`;
}

export const applicantCountSql = (): string =>
  `(SELECT count(*)::int FROM applications a JOIN jobs j ON j.id = a.job_id WHERE j.source_posting_id = p.id AND ${sentByApply("a")}) AS applicant_count`;

const detailSql = (withStatus: boolean, where: string): string =>
  `SELECT ${POSTING_COLS}${withStatus ? ", p.status" : ""}, p.description, p.requirements, p.work_conditions, ${DRAFT_SOURCE_COL}, ${postingFlags("$2")}, ${applicantCountSql()} FROM job_postings p WHERE ${where}`;

const postingSort = (url: URL): "latest" | "deadline" | "popular" => {
  const sort = url.searchParams.get("sort") || "latest";
  if (sort !== "latest" && sort !== "deadline" && sort !== "popular") {throw unprocessable("sort", "unsupported sort");}
  return sort;
};

const deadlineWindow = (ctx: Ctx, params: Array<unknown>, where: string): string => {
  const within = ctx.url.searchParams.get("deadlineWithin");
  if ((within === null || within === undefined) || within === "") {return where;}
  if (within !== "7") {throw unprocessable("deadlineWithin", "unsupported deadlineWithin");}
  const start = ctx.now.toISOString().slice(0, 10);
  const end = new Date(Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth(), ctx.now.getUTCDate() + 7)).toISOString().slice(0, 10);
  params.push(start, end);
  return where + ` AND p.deadline IS NOT NULL AND p.deadline >= $${params.length - 1}::date AND p.deadline <= $${params.length}::date`;
};

const recordPostingView = async (ctx: Ctx, postingId: string): Promise<void> => {
  // posting_views.user_id references users; the guest id has no row there.
  if (ctx.user.id === GUEST_ID) {return;}
  try {
    const inserted = await one(ctx.deps.query,
      "INSERT INTO posting_views (user_id, posting_id, viewed_on) VALUES ($1,$2,$3::date) ON CONFLICT DO NOTHING RETURNING posting_id",
      [ctx.user.id, postingId, koreanDay(ctx.now)]);
    if (!inserted) {return;}
    // Its author and everybody of its company read it without counting; the row stays for their recently viewed list.
    await query(ctx.deps.query,
      `UPDATE job_postings p SET view_count = COALESCE(p.view_count, 0) + 1 WHERE p.id = $1 AND p.created_by IS DISTINCT FROM $2
         AND NOT EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = p.company_id AND m.user_id = $2)`,
      [postingId, ctx.user.id]);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
  }
};

export async function listPostings(ctx: Ctx): Promise<Response> {
  const sort = postingSort(ctx.url);
  const loaded = await withPublicStatus(async (withStatus) => {
    const page = pageOf(ctx.url);
    const params: Array<unknown> = [ctx.user.id];
    let where = ` FROM job_postings p WHERE ${liveClause(withStatus)}`;
    where = appendPostingFilters(where, params, ctx.url, true);
    where = deadlineWindow(ctx, params, where);
    // $1 (the user) is only used by the row flags; Postgres rejects a bind with unused parameters, so reference it.
    const counted = sharedRows(ctx, "SELECT count(*)::int AS total" + where + " AND $1::uuid IS NOT NULL", params.slice());
    const cols = withStatus ? `${POSTING_COLS}, p.status` : POSTING_COLS;
    let sql = `SELECT ${cols}, ${postingFlags("$1")}` + where;
    // shortcut: deadline and popular ignore the cursor; (created_at, id) is not their rank
    if (sort === "latest" && page.cursor) {
      params.push(page.cursor.createdAt, page.cursor.id);
      sql += ` AND (p.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
    }
    params.push(page.limit + 1);
    const order = sort === "deadline"
      ? "p.deadline ASC NULLS LAST, p.created_at DESC, p.id DESC"
      : sort === "popular"
        ? "p.view_count DESC, p.created_at DESC, p.id DESC"
        : "p.created_at DESC, p.id DESC";
    sql += ` ORDER BY ${order} LIMIT $${params.length}`;
    const [count, rows] = await Promise.all([counted, query(ctx.deps.query, sql, params)]);
    return { total: Number(count.rows[0]?.total ?? 0), rows, page };
  });
  const mapped = loaded.rows.rows.map((row) => ({ item: postingDto(row, false), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, loaded.page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, loaded.total);
}

export async function listPostingLocations(ctx: Ctx): Promise<Response> {
  const level = ctx.url.searchParams.get("level") ?? "district";
  if (level !== "district" && level !== "city") {throw fieldError("level", "must be district or city");}
  const rows = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    const place = level === "city" ? String.raw`(regexp_split_to_array(btrim(p.location), '\s+'))[1]` : "p.location";
    let sql = `SELECT ${place} AS location, count(*)::int AS count FROM job_postings p WHERE ${liveClause(withStatus)} AND $1::uuid IS NOT NULL`;
    sql = appendPostingFilters(sql, params, ctx.url, false);
    sql += level === "city" ? " GROUP BY 1 ORDER BY 2 DESC, 1 ASC" : " GROUP BY p.location ORDER BY count DESC, p.location ASC";
    return query(ctx.deps.query, sql, params);
  });
  return data(200, rows.rows.map((row) => ({ location: String(row.location ?? ""), count: Number(row.count ?? 0) })), ctx.rid);
}

const facetWhere = (withStatus: boolean): string =>
  ` FROM job_postings p WHERE ${liveClause(withStatus)} AND $1::uuid IS NOT NULL`;

const careerFacet = async (ctx: Ctx): Promise<Array<{ id: string; count: number }>> => {
  const row = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    const selects = CAREER_BUCKETS.map((bucket) => `count(*) FILTER (WHERE ${bucket.where})::int AS ${bucket.alias}`).join(", ");
    let sql = `SELECT ${selects}` + facetWhere(withStatus);
    sql = appendPostingFilters(sql, params, ctx.url, true, { career: true });
    return (await sharedRows(ctx, sql, params)).rows[0] ?? null;
  });
  return CAREER_BUCKETS.map((bucket) => ({ id: bucket.id, count: Number(row?.[bucket.alias] ?? 0) }));
};

const categoryFacet = async (ctx: Ctx): Promise<Array<{ id: string; count: number }>> => {
  const rows = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    let sql = "SELECT p.job_category AS id, count(*)::int AS count" + facetWhere(withStatus);
    sql = appendPostingFilters(sql, params, ctx.url, true, { category: true });
    sql += " GROUP BY p.job_category";
    return sharedRows(ctx, sql, params);
  });
  const counts = new Map(rows.rows.map((item) => [String(item.id ?? ""), Number(item.count ?? 0)]));
  return [...JOB_CATEGORIES].map((id) => ({ id, count: counts.get(id) ?? 0 }));
};

const employmentFacet = async (ctx: Ctx): Promise<Array<{ id: string; count: number }>> => {
  const rows = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    let sql = "SELECT p.employment_type AS id, count(*)::int AS count" + facetWhere(withStatus);
    sql = appendPostingFilters(sql, params, ctx.url, true, { employment: true });
    sql += " GROUP BY p.employment_type";
    return sharedRows(ctx, sql, params);
  });
  const counts = new Map(rows.rows.map((item) => [String(item.id ?? ""), Number(item.count ?? 0)]));
  return [...EMPLOYMENT].map((id) => ({ id, count: counts.get(id) ?? 0 }));
};

const locationFacet = async (ctx: Ctx): Promise<Array<{ id: string; count: number }>> => {
  const rows = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    let sql = "SELECT p.location AS id, count(*)::int AS count" + facetWhere(withStatus);
    sql = appendPostingFilters(sql, params, ctx.url, false);
    sql += " GROUP BY p.location ORDER BY count DESC, p.location ASC";
    return sharedRows(ctx, sql, params);
  });
  return rows.rows
    .filter((item) => Number(item.count ?? 0) > 0)
    .map((item) => ({ id: String(item.id ?? ""), count: Number(item.count ?? 0) }));
};

export const skillRows = async (ctx: Ctx, filtered: boolean): Promise<Array<{ id: string; count: number }>> => {
  const rows = await withPublicStatus(async (withStatus) => {
    const params: Array<unknown> = [ctx.user.id];
    let sql = `SELECT sk AS id, count(*)::int AS count FROM job_postings p, jsonb_array_elements_text(COALESCE(p.skills, '[]'::jsonb)) sk WHERE ${liveClause(withStatus)} AND $1::uuid IS NOT NULL`;
    if (filtered) {sql = appendPostingFilters(sql, params, ctx.url, true, { skills: true });}
    sql += " GROUP BY sk ORDER BY count DESC, sk ASC";
    return sharedRows(ctx, sql, params);
  });
  return rows.rows
    .filter((row) => Number(row.count ?? 0) > 0)
    .map((row) => ({ id: String(row.id ?? ""), count: Number(row.count ?? 0) }));
};

const SKILL_LIMIT = { fallback: 20, max: 50 };

const skillLimit = (url: URL): number => {
  const raw = url.searchParams.get("limit");
  if (raw === null) {return SKILL_LIMIT.fallback;}
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > SKILL_LIMIT.max) {throw fieldError("limit", `must be an integer from 1 to ${SKILL_LIMIT.max}`);}
  return limit;
};

export const listSkills = async (ctx: Ctx): Promise<Response> => {
  const needle = (ctx.url.searchParams.get("q") ?? "").trim();
  if (codePoints(needle) > 40) {throw fieldError("q", "must be at most 40 characters");}
  const limit = skillLimit(ctx.url);
  const rows = await withPublicStatus((withStatus) => query(ctx.deps.query,
    `SELECT sk AS name, count(*)::int AS posting_count FROM job_postings p, jsonb_array_elements_text(COALESCE(p.skills, '[]'::jsonb)) sk
     WHERE ${liveClause(withStatus)} AND $1::uuid IS NOT NULL AND ($2::text = '' OR strpos(lower(sk), lower($2::text)) > 0)
     GROUP BY sk ORDER BY (strpos(lower(sk), lower($2::text)) = 1) DESC, posting_count DESC, sk ASC LIMIT $3::int`,
    [ctx.user.id, needle, limit]));
  return data(200, rows.rows.map((row) => ({ name: String(row.name ?? ""), postingCount: Number(row.posting_count ?? 0) })), ctx.rid);
};

export const listPostingFacets = async (ctx: Ctx): Promise<Response> => {
  const [career, category, employmentType, location, skills] = await Promise.all([
    careerFacet(ctx), categoryFacet(ctx), employmentFacet(ctx), locationFacet(ctx), skillRows(ctx, true),
  ]);
  return data(200, { career, category, employmentType, location, skills }, ctx.rid);
};

export async function getPosting(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const opened = withPublicStatus((withStatus) => one(ctx.deps.query,
    detailSql(withStatus, `p.id = $1 AND ${openClause(withStatus)}`),
    [id, ctx.user.id]));
  const memberOf = async (): Promise<boolean> => {
    const member = await one(ctx.deps.query,
      "SELECT p.id FROM job_postings p JOIN company_members m ON m.company_id = p.company_id AND m.user_id = $2 WHERE p.id = $1",
      [id, ctx.user.id]);
    return Boolean(member);
  };
  const [open, member] = await Promise.all([opened, ctx.user.id === GUEST_ID ? false : memberOf()]);
  if (open) {
    await afterResponse(ctx, recordPostingView(ctx, id));
    return data(200, postingDto(open, true, member), ctx.rid);
  }
  if (!member) {throw notFound();}
  const closed = await withPublicStatus((withStatus) => one(ctx.deps.query, detailSql(withStatus, "p.id = $1"), [id, ctx.user.id]));
  if (!closed) {throw notFound();}
  await afterResponse(ctx, recordPostingView(ctx, id));
  return data(200, postingDto(closed, true, true), ctx.rid);
}

export async function searchPostings(ctx: Ctx, q: string): Promise<Response> {
  const sort = searchSortMode(ctx.url);
  const loaded = await withPublicStatus(async (withStatus) => {
    const page = pageOf(ctx.url);
    assertSearchCursor(ctx.url, sort);
    const forms = queryForms(q);
    const params: Array<unknown> = [ctx.user.id, forms.raw, forms.choseong, forms.jamo, forms.hangul, forms.hangulJamo];
    const cols = withStatus ? `${POSTING_COLS}, p.status` : POSTING_COLS;
    let sql = `SELECT ${cols}, ${postingFlags("$1")} FROM job_postings p WHERE ${liveClause(withStatus)} AND (
        p.title ILIKE '%' || $2 || '%' ESCAPE '\\' OR p.company ILIKE '%' || $2 || '%' ESCAPE '\\'
        OR ($3 <> '' AND p.search_choseong LIKE '%' || $3 || '%' ESCAPE '\\')
        OR ($4 <> '' AND p.search_jamo LIKE $4 || '%' ESCAPE '\\')
        OR ($5 <> '' AND (p.title ILIKE '%' || $5 || '%' ESCAPE '\\' OR p.company ILIKE '%' || $5 || '%' ESCAPE '\\' OR p.search_jamo LIKE $6 || '%' ESCAPE '\\'))
      )`;
    const total = await countWhere(ctx, sql, " FROM job_postings p", params.slice());
    if (page.cursor) {
      params.push(page.cursor.createdAt, page.cursor.id);
      sql += ` AND (p.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
    }
    params.push(page.limit + 1);
    const order = sort === "latest"
      ? "p.created_at DESC, p.id DESC"
      : `${relevance("p.title", "p.company")}, p.created_at DESC, p.id DESC`;
    sql += ` ORDER BY ${order} LIMIT $${params.length}`;
    const rows = await query(ctx.deps.query, sql, params);
    return { rows, page, total };
  });
  const mapped = loaded.rows.rows.map((row) => ({ item: postingDto(row, false), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, loaded.page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), stampSearchCursor(paged.nextCursor, sort), paged.hasMore, ctx.rid, loaded.total);
}
