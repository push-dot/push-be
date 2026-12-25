import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import type { Row } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { data, fieldError, jsonList, pageBody, parseUuid } from "../http.ts";
import { pageOf, pageResult } from "../page.ts";
import type { Ctx } from "../types.ts";
import { applicationFlags, postingDto, POSTING_COLS, openClause, withPublicStatus, countWhere } from "./recruiting-shared.ts";

export async function listBookmarks(ctx: Ctx): Promise<Response> {
  const loaded = await withPublicStatus(async (withStatus) => {
    const page = pageOf(ctx.url);
    const params: Array<unknown> = [ctx.user.id];
    const cols = withStatus ? `${POSTING_COLS}, p.status` : POSTING_COLS;
    let sql = `SELECT ${cols}, bk.created_at AS bookmark_created_at, true AS bookmarked,
      ${applicationFlags("$1")}
      FROM bookmarks bk JOIN job_postings p ON p.id = bk.posting_id
      WHERE bk.user_id = $1 AND ${openClause(withStatus)}`;
    const total = await countWhere(ctx, sql, " FROM bookmarks bk", params.slice());
    if (page.cursor) {
      params.push(page.cursor.createdAt, page.cursor.id);
      sql += ` AND (bk.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
    }
    params.push(page.limit + 1);
    sql += ` ORDER BY bk.created_at DESC, p.id DESC LIMIT $${params.length}`;
    const rows = await query(ctx.deps.query, sql, params);
    return { rows, page, total };
  });
  const mapped = loaded.rows.rows.map((row) => ({ item: postingDto(row, false), createdAt: row.bookmark_created_at, id: String(row.id) }));
  const paged = pageResult(mapped, loaded.page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, loaded.total);
}

const viewStamp = (value: unknown): string => {
  if (value instanceof Date) {return value.toISOString();}
  const text = String(value ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {return `${text}T00:00:00.000Z`;}
  return text;
};

export const listPostingViews = async (ctx: Ctx): Promise<Response> => {
  try {
    const loaded = await withPublicStatus(async (withStatus) => {
      const page = pageOf(ctx.url);
      const params: Array<unknown> = [ctx.user.id];
      const cols = withStatus ? `${POSTING_COLS}, p.status` : POSTING_COLS;
      const flags = `EXISTS (SELECT 1 FROM bookmarks b WHERE b.user_id = $1 AND b.posting_id = p.id) AS bookmarked,
        ${applicationFlags("$1")}`;
      const open = openClause(withStatus);
      const totalRow = await one(ctx.deps.query,
        `SELECT count(*)::int AS total FROM (
           SELECT pv.posting_id FROM posting_views pv JOIN job_postings p ON p.id = pv.posting_id
           WHERE pv.user_id = $1::uuid AND ${open} GROUP BY pv.posting_id
         ) cards`,
        params.slice());
      let sql = `SELECT ${cols}, v.viewed_on, ${flags}
        FROM (
          SELECT pv.posting_id, max(pv.viewed_on) AS viewed_on
          FROM posting_views pv WHERE pv.user_id = $1::uuid GROUP BY pv.posting_id
        ) v
        JOIN job_postings p ON p.id = v.posting_id
        WHERE ${open}`;
      if (page.cursor) {
        params.push(page.cursor.createdAt, page.cursor.id);
        sql += ` AND (v.viewed_on, p.id) < ($${params.length - 1}::date, $${params.length}::uuid)`;
      }
      params.push(page.limit + 1);
      sql += ` ORDER BY v.viewed_on DESC, p.id DESC LIMIT $${params.length}`;
      const rows = await query(ctx.deps.query, sql, params);
      return { rows, page, total: Number(totalRow?.total ?? 0) };
    });
    const mapped = loaded.rows.rows.map((row) => ({ item: postingDto(row, false), createdAt: viewStamp(row.viewed_on), id: String(row.id) }));
    const paged = pageResult(mapped, loaded.page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
    return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, loaded.total);
  } catch (error) {
    if (!isMissingRelation(error) && !isUndefinedColumn(error)) {throw error;}
    return pageBody([], null, false, ctx.rid, 0);
  }
};

const DOC_STATUS_LABEL = new Map([["NONE", "서류 없음"], ["DRAFT", "초안 있음"], ["READY", "서류 준비됨"]]);

const postingIdsOf = (url: URL): Array<string> => {
  const all = url.searchParams.getAll("postingIds");
  if (all.length !== 1) {throw fieldError("postingIds", "required");}
  const tokens = all[0].split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (!tokens.length) {throw fieldError("postingIds", "required");}
  const ids: Array<string> = [];
  for (const token of tokens) {
    const id = parseUuid(token);
    if (!id) {throw fieldError("postingIds", "must be a UUID");}
    if (!ids.includes(id)) {ids.push(id);}
  }
  if (ids.length > 50) {throw fieldError("postingIds", "too many ids");}
  return ids;
};

const atStamp = (value: unknown): string => value instanceof Date ? value.toISOString() : String(value ?? "");

export const listPostingDocumentStatus = async (ctx: Ctx): Promise<Response> => {
  const ids = postingIdsOf(ctx.url);
  const apps = await query(ctx.deps.query,
    `SELECT a.id AS application_id, j.source_posting_id AS posting_id
     FROM applications a JOIN jobs j ON j.id = a.job_id
     WHERE a.user_id = $1::uuid AND j.source_posting_id = ANY($2::uuid[])`,
    [ctx.user.id, ids]);
  const byPosting = new Map<string, Array<string>>();
  for (const row of apps.rows) {
    const postingId = String(row.posting_id);
    const list = byPosting.get(postingId) ?? [];
    list.push(String(row.application_id));
    byPosting.set(postingId, list);
  }
  const appIds = apps.rows.map((row) => String(row.application_id));
  const docs = appIds.length
    ? await query(ctx.deps.query,
      `SELECT d.application_id, d.status, d.updated_at, d.id, d.user_id
       FROM documents d
       WHERE d.user_id = $1::uuid AND d.status <> 'ARCHIVED' AND d.application_id = ANY($2::uuid[])`,
      [ctx.user.id, appIds])
    : { rows: [] satisfies Array<Row> };
  const snaps = appIds.length
    ? await query(ctx.deps.query,
      `SELECT s.application_id FROM application_snapshots s WHERE s.application_id = ANY($1::uuid[])`,
      [appIds])
    : { rows: [] satisfies Array<Row> };
  const snapSet = new Set(snaps.rows.map((row) => String(row.application_id)));
  const best = new Map<string, { status: string; updatedAt: string; id: string }>();
  for (const row of docs.rows) {
    if (String(row.user_id ?? ctx.user.id) !== ctx.user.id) {continue;}
    if (String(row.status) === "ARCHIVED") {continue;}
    const appId = String(row.application_id);
    const postingId = [...byPosting.entries()].find(([, list]) => list.includes(appId))?.[0];
    if (!postingId) {continue;}
    const pick = { status: String(row.status), updatedAt: atStamp(row.updated_at), id: String(row.id) };
    const current = best.get(postingId);
    if (!current || pick.updatedAt > current.updatedAt || (pick.updatedAt === current.updatedAt && pick.id > current.id)) {best.set(postingId, pick);}
  }
  const items = ids.map((postingId) => {
    const doc = best.get(postingId);
    let status = "NONE";
    if (doc) {status = doc.status === "FINALIZED" ? "READY" : doc.status === "DRAFT" ? "DRAFT" : "NONE";}
    else if ((byPosting.get(postingId) ?? []).some((appId) => snapSet.has(appId))) {status = "READY";}
    return { postingId, status, label: DOC_STATUS_LABEL.get(status) };
  });
  return data(200, { items }, ctx.rid);
};

const clipText = (value: string, max: number): string => {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
};

const textItems = (value: unknown): Array<string> => jsonList(value).map((item) => (typeof item === "string" ? item : ""));

export const listSuggestedExperiences = async (ctx: Ctx): Promise<Response> => {
  let rows: Array<Row> = [];
  try {
    const result = await query(ctx.deps.query,
      `SELECT g.id, g.preferred_missing, g.missing, g.application_id, j.company, j.title, j.source_posting_id
       FROM gap_analyses g
       JOIN applications a ON a.id = g.application_id
       JOIN jobs j ON j.id = a.job_id
       WHERE g.user_id = $1::uuid AND a.user_id = $1::uuid
       ORDER BY g.created_at DESC, g.id DESC`,
      [ctx.user.id]);
    rows = result.rows;
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
  }
  const seen = new Set<string>();
  const items: Array<JsonObject> = [];
  for (const row of rows) {
    const groups: Array<[string, unknown]> = [["preferred", row.preferred_missing], ["missing", row.missing]];
    for (const [kind, raw] of groups) {
      textItems(raw).forEach((text, index) => {
        if (items.length >= 5) {return;}
        const title = text.trim();
        if (!title || seen.has(title)) {return;}
        seen.add(title);
        const company = String(row.company ?? "").trim();
        const job = String(row.title ?? "").trim();
        items.push({
          id: `${String(row.id)}:${kind}:${index}`,
          title: clipText(title, 80),
          sub: kind === "preferred" ? "우대 사항" : "자격 요건",
          meta: company && job ? `${company} · ${job}` : company || job,
          postingId: (row.source_posting_id === null || row.source_posting_id === undefined) || row.source_posting_id === "" ? null : String(row.source_posting_id),
          applicationId: String(row.application_id),
        });
      });
    }
    if (items.length >= 5) {break;}
  }
  return data(200, { items }, ctx.rid);
};

const CATEGORY_LABEL = new Map([
  ["dev", "개발"], ["data", "데이터"], ["design", "디자인"], ["plan", "기획"], ["marketing", "마케팅"], ["sales", "영업"], ["hr", "인사"], ["ops", "운영"],
]);

const categoryLabel = (value: unknown): string => CATEGORY_LABEL.get(String(value ?? "")) ?? "커리어";

const objectList = (value: unknown): Array<JsonObject> =>
  jsonList(value).filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item));

const nonBlank = (value: unknown): string => typeof value === "string" ? value.trim() : "";

export const listCareerTopics = async (ctx: Ctx): Promise<Response> => {
  const items: Array<{ id: string; title: string; sub: string; source: string }> = [];
  let category = "";
  try {
    const profile = await one(ctx.deps.query, "SELECT job_category, careers FROM profiles WHERE user_id = $1::uuid", [ctx.user.id]);
    if (profile) {
      category = String(profile.job_category ?? "");
      const career = objectList(profile.careers).find((row) => nonBlank(row.role) || nonBlank(row.description));
      if (career) {
        const role = nonBlank(career.role);
        const description = nonBlank(career.description);
        items.push({
          id: "career",
          title: role || clipText(description, 40),
          sub: `${categoryLabel(profile.job_category)} · 이력서 경력에서`,
          source: "career",
        });
      }
    }
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
  }
  try {
    const app = await one(ctx.deps.query,
      `SELECT title FROM applications WHERE user_id = $1::uuid AND stage <> 'REJECTED' AND stage <> 'WITHDRAWN' ORDER BY updated_at DESC, id DESC LIMIT 1`,
      [ctx.user.id]);
    const title = nonBlank(app?.title);
    if (title) {items.push({ id: "application", title: `${title} 준비`, sub: "커리어 · 지원 현황에서", source: "application" });}
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
  }
  try {
    const gaps = await query(ctx.deps.query,
      `SELECT missing FROM gap_analyses WHERE user_id = $1::uuid ORDER BY created_at DESC, id DESC`,
      [ctx.user.id]);
    const gap = gaps.rows.map((row) => textItems(row.missing)[0] ?? "").find((text) => text.trim());
    if (gap) {
      items.push({
        id: "gap",
        title: clipText(gap.trim(), 80),
        sub: `${categoryLabel(category)} · 역량 보완에서`,
        source: "gap",
      });
    }
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
  }
  return data(200, { items: items.slice(0, 3) }, ctx.rid);
};

const TENURE_CHIP = new Map([
  ["0-2", "경력 0–2년"],
  ["3-5", "경력 3–5년"],
  ["6-9", "경력 6–9년"],
  ["10+", "경력 10년+"],
]);

export const listMatchChips = async (ctx: Ctx): Promise<Response> => {
  const profile = await one(ctx.deps.query,
    "SELECT job_category, tenure_years, skills, careers FROM profiles WHERE user_id = $1::uuid",
    [ctx.user.id]);
  if (!profile) {return data(200, { chips: [] }, ctx.rid);}
  const chips: Array<string> = [];
  const label = CATEGORY_LABEL.get(String(profile.job_category ?? ""));
  const role = objectList(profile.careers).map((row) => nonBlank(row.role)).find(Boolean);
  if (label && role) {chips.push(`${label} · ${role}`);}
  else if (label) {chips.push(label);}
  const tenure = TENURE_CHIP.get(String(profile.tenure_years ?? ""));
  if (tenure) {chips.push(tenure);}
  for (const skill of textItems(profile.skills)) {
    const text = skill.trim();
    if (!text || chips.includes(text)) {continue;}
    chips.push(text);
    if (chips.length >= 8) {break;}
  }
  return data(200, { chips: chips.slice(0, 8) }, ctx.rid);
};
