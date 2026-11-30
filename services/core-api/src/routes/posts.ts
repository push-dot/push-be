import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import { queryForms, searchFields } from "../hangul.ts";
import { asBool, codePoints, data, fieldError, jsonList, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Row } from "../db.ts";
import type { Ctx } from "../types.ts";
import { VERIFIED_COMPANY_NAME, liveVerificationJoin } from "./company-verification.ts";
import {
  unprocessable,
  notFound,
  readObject,
  rejectFields,
  textOf,
  imageKeyOf,
  imageUrl,
  countWhere,
  relevance,
  NOT_DELETING,
  notify,
  searchSortMode,
  assertSearchCursor,
  stampSearchCursor,
} from "./recruiting-shared.ts";

const POST_CATEGORIES = new Set(["work", "dev", "daily", "career", "talk", "coffeechat", "marketing"]);

function appendTextSearch(sql: string, params: Array<unknown>, q: string, columns: Array<string>): string {
  if (!q) {return sql;}
  if (codePoints(q) > 200) {throw fieldError("q", "must be at most 200 characters");}
  const forms = queryForms(q);
  params.push(forms.raw, forms.choseong, forms.jamo, forms.hangul, forms.hangulJamo);
  const raw = params.length - 4;
  const cho = params.length - 3;
  const jamo = params.length - 2;
  const hangul = params.length - 1;
  const hangulJamo = params.length;
  const parts = columns.map((column) => `${column} ILIKE '%' || $${raw} || '%' ESCAPE '\\'`).join(" OR ");
  const hangulParts = columns.map((column) => `${column} ILIKE '%' || $${hangul} || '%' ESCAPE '\\'`).join(" OR ");
  sql += ` AND ((${parts})
    OR ($${cho} <> '' AND search_choseong LIKE '%' || $${cho} || '%' ESCAPE '\\')
    OR ($${jamo} <> '' AND search_jamo LIKE $${jamo} || '%' ESCAPE '\\')
    OR ($${hangul} <> '' AND ((${hangulParts}) OR search_jamo LIKE $${hangulJamo} || '%' ESCAPE '\\')))`;
  return sql;
}

const COMPANY_COLS = `co.name AS company_name, CASE WHEN u.is_employer THEN co.logo_key END AS logo_key, ${VERIFIED_COMPANY_NAME} AS verified_company_name`;
const COMPANY_JOINS = " LEFT JOIN company_members cm ON cm.user_id = u.id LEFT JOIN companies co ON co.id = cm.company_id";
const AUTHOR_COLS = `u.display_name, u.is_employer, (SELECT pr.avatar_key FROM profiles pr LEFT JOIN user_settings ps ON ps.user_id = pr.user_id WHERE pr.user_id = u.id AND COALESCE(ps.profile_public, true)) AS avatar_key, ${COMPANY_COLS}`;
const AUTHOR_JOINS = `${COMPANY_JOINS} ${liveVerificationJoin("u.id")}`;

const textOrNull = (value: unknown): string | null => (value === null || value === undefined || value === "" ? null : String(value));

const authorDto = (row: Row) => {
  const verified = textOrNull(row.verified_company_name);
  return {
    id: String(row.user_id ?? ""),
    displayName: String(row.display_name ?? ""),
    employer: asBool(row.is_employer),
    companyName: textOrNull(row.company_name),
    verifiedCompany: verified === null ? null : { name: verified },
    avatarUrl: imageUrl(row.avatar_key),
    logoUrl: imageUrl(row.logo_key),
  };
};

function postDto(row: Row) {
  return {
    id: String(row.id),
    author: authorDto(row),
    category: String(row.category ?? ""),
    title: String(row.title ?? ""),
    body: String(row.body ?? ""),
    imageUrls: jsonList(row.image_keys).map((key) => imageUrl(key)).filter((url) => (url !== null && url !== undefined)),
    commentCount: Number(row.comment_count ?? 0),
    viewCount: Number(row.view_count ?? 0),
    saved: asBool(row.saved),
    createdAt: ts(row.created_at),
  };
}

// viewer is the SQL placeholder of the reading user; a guest id matches no post_saves row, so saved is false.
const postSql = (viewer: string): string => `p.id, p.user_id, ${AUTHOR_COLS}, p.category, p.title, p.body, p.image_keys, p.view_count, p.created_at,
  (SELECT count(*)::int FROM post_comments c WHERE c.post_id = p.id) AS comment_count,
  EXISTS (SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ${viewer}) AS saved
  FROM posts p JOIN users u ON u.id = p.user_id AND ${NOT_DELETING}${AUTHOR_JOINS}`;

const AUTHOR_SQL = `SELECT u.id AS user_id, ${AUTHOR_COLS} FROM users u${AUTHOR_JOINS} WHERE u.id = $1`;

const withoutCompanyJoin = (sql: string): string => sql
  .replaceAll(COMPANY_COLS, "NULL::text AS company_name, NULL::text AS logo_key, NULL::text AS verified_company_name")
  .replaceAll(COMPANY_JOINS, "");

const queryPosts = async (ctx: Ctx, sql: string, params: Array<unknown>) => {
  try {
    return await query(ctx.deps.query, sql, params);
  } catch (error) {
    if (!sql.includes("company_members") || !(isMissingRelation(error) || isUndefinedColumn(error))) {throw error;}
    const fallback = withoutCompanyJoin(sql);
    if (fallback === sql || fallback.includes("company_members") || fallback.includes("companies")) {throw error;}
    return query(ctx.deps.query, fallback, params);
  }
};

const onePost = async (ctx: Ctx, sql: string, params: Array<unknown>) => {
  const result = await queryPosts(ctx, sql, params);
  return result.rows[0] ?? null;
};

async function listPosts(ctx: Ctx): Promise<Response> {
  const page = pageOf(ctx.url);
  const sort = ctx.url.searchParams.get("sort") || "latest";
  if (sort !== "latest" && sort !== "popular") {throw unprocessable("sort", "unsupported sort");}
  const period = ctx.url.searchParams.get("period") || "";
  if (period !== "" && period !== "week") {throw unprocessable("period", "unsupported period");}
  const category = ctx.url.searchParams.get("category");
  if (category && !POST_CATEGORIES.has(category)) {throw unprocessable("category", "unsupported category");}
  const params: Array<unknown> = [ctx.user.id];
  let sql = "SELECT " + postSql("$1") + " WHERE 1=1";
  if (category) {
    params.push(category);
    sql += ` AND p.category = $${params.length}`;
  }
  const q = ctx.url.searchParams.get("q") || "";
  sql = appendTextSearch(sql, params, q, ["p.title", "p.body"]);
  if (period === "week") {
    params.push(new Date(ctx.now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString());
    sql += ` AND p.created_at >= $${params.length}::timestamptz`;
  }
  // shortcut: popular ignores the cursor; (created_at, id) is not its rank
  if (sort === "latest" && page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (p.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  const order = sort === "popular" ? "p.view_count DESC, p.created_at DESC, p.id DESC" : "p.created_at DESC, p.id DESC";
  sql += ` ORDER BY ${order} LIMIT $${params.length}`;
  const rows = await queryPosts(ctx, sql, params);
  const mapped = rows.rows.map((row) => ({ item: postDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

export async function searchPosts(ctx: Ctx, q: string): Promise<Response> {
  const sort = searchSortMode(ctx.url);
  const page = pageOf(ctx.url);
  assertSearchCursor(ctx.url, sort);
  const forms = queryForms(q);
  const params: Array<unknown> = [forms.raw, forms.choseong, forms.jamo, forms.hangul, forms.hangulJamo, ctx.user.id];
  let sql = `SELECT ${postSql("$6")} WHERE (
      p.title ILIKE '%' || $1 || '%' ESCAPE '\\' OR p.body ILIKE '%' || $1 || '%' ESCAPE '\\'
      OR ($2 <> '' AND p.search_choseong LIKE '%' || $2 || '%' ESCAPE '\\')
      OR ($3 <> '' AND p.search_jamo LIKE $3 || '%' ESCAPE '\\')
      OR ($4 <> '' AND (p.title ILIKE '%' || $4 || '%' ESCAPE '\\' OR p.body ILIKE '%' || $4 || '%' ESCAPE '\\' OR p.search_jamo LIKE $5 || '%' ESCAPE '\\'))
    )`;
  const total = await countWhere(ctx, sql, " FROM posts p", params.slice());
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (p.created_at, p.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  const order = sort === "latest"
    ? "p.created_at DESC, p.id DESC"
    : `${relevance("p.title", "p.body", "$1", "$2", "$4")}, p.created_at DESC, p.id DESC`;
  sql += ` ORDER BY ${order} LIMIT $${params.length}`;
  const rows = await queryPosts(ctx, sql, params);
  const mapped = rows.rows.map((row) => ({ item: postDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), stampSearchCursor(paged.nextCursor, sort), paged.hasMore, ctx.rid, total);
}

const authorRowOf = async (ctx: Ctx): Promise<Row> => {
  const row = await onePost(ctx, AUTHOR_SQL, [ctx.user.id]);
  return { is_employer: ctx.user.accountType === "EMPLOYER", ...row, user_id: ctx.user.id, display_name: ctx.user.displayName };
};

async function createPost(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  rejectFields(body, ["userId", "createdAt", "id", "viewCount", "author"]);
  if (typeof body.category !== "string" || !POST_CATEGORIES.has(body.category)) {
    throw unprocessable("category", "unsupported category");
  }
  const title = textOf(body.title, "title", 1, 100);
  const text = textOf(body.body, "body", 1, 5000);
  const imageKeys = (body.imageKeys === null || body.imageKeys === undefined) ? [] : body.imageKeys;
  if (!Array.isArray(imageKeys) || imageKeys.length > 4) {throw fieldError("imageKeys", "at most 4 images");}
  const keys = imageKeys.map((key) => imageKeyOf(key, "imageKeys")).filter((key): key is string => (key !== null && key !== undefined));
  const fields = searchFields(`${title}\n${text}`);
  const id = crypto.randomUUID();
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    `INSERT INTO posts (id, user_id, category, title, body, image_keys, view_count, search_text, search_choseong, search_jamo, created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,0,$7,$8,$9,$10)`,
    [id, ctx.user.id, body.category, title, text, JSON.stringify(keys), fields.text, fields.choseong, fields.jamo, now]);
  const author = await authorRowOf(ctx);
  return data(201, postDto({
    ...author, id, category: body.category, title, body: text,
    image_keys: keys, view_count: 0, comment_count: 0, saved: false, created_at: now,
  }), ctx.rid);
}

async function getPost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    `UPDATE posts SET view_count = view_count + 1 WHERE id = $1 RETURNING id`,
    [id]);
  if (!row) {throw notFound();}
  const full = await onePost(ctx, "SELECT " + postSql("$2") + " WHERE p.id = $1", [id, ctx.user.id]);
  if (!full) {throw notFound();}
  return data(200, postDto(full), ctx.rid);
}

async function listComments(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const post = await one(ctx.deps.query, "SELECT id FROM posts WHERE id = $1", [id]);
  if (!post) {throw notFound();}
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [id];
  let sql = `SELECT c.id, c.user_id, ${AUTHOR_COLS}, c.body, c.created_at, to_jsonb(c) ->> 'parent_id' AS parent_id
    FROM post_comments c JOIN users u ON u.id = c.user_id${AUTHOR_JOINS} WHERE c.post_id = $1`;
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (c.created_at, c.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY c.created_at DESC, c.id DESC LIMIT $${params.length}`;
  const rows = await queryPosts(ctx, sql, params);
  const mapped = rows.rows.map((row) => ({
    item: {
      id: String(row.id),
      author: authorDto(row),
      body: String(row.body ?? ""),
      parentId: (row.parent_id === null || row.parent_id === undefined) || row.parent_id === "" ? null : String(row.parent_id),
      createdAt: ts(row.created_at),
    },
    createdAt: row.created_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

async function createComment(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const post = await one(ctx.deps.query, "SELECT id, user_id, title FROM posts WHERE id = $1", [id]);
  if (!post) {throw notFound();}
  const body = await readObject(ctx.request);
  const text = textOf(body.body, "body", 1, 1000);
  let parentId: string | null = null;
  let parentAuthor = "";
  if ((body.parentId !== null && body.parentId !== undefined) && body.parentId !== "") {
    parentId = requireUuid(String(body.parentId), "parentId");
    const parent = await one(ctx.deps.query,
      "SELECT id, user_id FROM post_comments WHERE id = $1 AND post_id = $2",
      [parentId, id]);
    if (!parent) {throw notFound();}
    parentAuthor = String(parent.user_id);
  }
  const commentId = crypto.randomUUID();
  const now = ctx.now.toISOString();
  try {
    await query(ctx.deps.query,
      "INSERT INTO post_comments (id, post_id, user_id, body, created_at, parent_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [commentId, id, ctx.user.id, text, now, parentId]);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    await query(ctx.deps.query,
      "INSERT INTO post_comments (id, post_id, user_id, body, created_at) VALUES ($1,$2,$3,$4,$5)",
      [commentId, id, ctx.user.id, text, now]);
  }
  await notify(ctx, String(post.user_id), "COMMENT", "새 댓글", text, { kind: "post", id });
  if (parentAuthor) {await notify(ctx, parentAuthor, "COMMENT", "답글을 남겼어요", text, { kind: "post", id });}
  return data(201, {
    id: commentId,
    author: authorDto(await authorRowOf(ctx)),
    body: text,
    parentId,
    createdAt: ts(now),
  }, ctx.rid);
}

const MY_SORTS = new Map([
  ["latest", "p.created_at DESC, p.id DESC"],
  ["views", "p.view_count DESC, p.created_at DESC, p.id DESC"],
  ["comments", "comment_count DESC, p.created_at DESC, p.id DESC"],
]);

const mySortOf = (url: URL): string => {
  const sort = url.searchParams.get("sort") || "latest";
  if (!MY_SORTS.has(sort)) {throw unprocessable("sort", "unsupported sort");}
  return sort;
};

type OwnedList = { join: string; where: string; at: string };
const OWN_POSTS: OwnedList = { join: "", where: "p.user_id = $1", at: "p.created_at" };
const SAVED_POSTS: OwnedList = { join: "JOIN post_saves s ON s.post_id = p.id", where: "s.user_id = $1", at: "s.created_at" };
const COMMENTED_POSTS: OwnedList = { join: "", where: "p.id IN (SELECT post_id FROM post_comments WHERE user_id = $1)", at: "p.created_at" };

// shortcut: views and comments ignore the cursor and answer the first `limit` rows without a next page, since the
// (created_at, id) cursor is not their rank. A reader has few posts; upgrade to a rank cursor if lists pass the limit of 100.
async function listOwnedPosts(ctx: Ctx, list: OwnedList): Promise<Response> {
  const page = pageOf(ctx.url);
  const sort = mySortOf(ctx.url);
  const params: Array<unknown> = [ctx.user.id];
  let sql = `SELECT ${list.at} AS cursor_at, ${postSql("$1")} ${list.join} WHERE ${list.where}`;
  const total = await countWhere(ctx, sql, " FROM posts p", params.slice());
  if (sort === "latest" && page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (${list.at}, p.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY ${sort === "latest" ? `${list.at} DESC, p.id DESC` : MY_SORTS.get(sort)} LIMIT $${params.length}`;
  const rows = await queryPosts(ctx, sql, params);
  const mapped = rows.rows.map((row) => ({ item: postDto(row), createdAt: row.cursor_at, id: String(row.id) }));
  if (sort !== "latest") {return pageBody(mapped.slice(0, page.limit).map((row) => row.item), null, false, ctx.rid, total);}
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, total);
}

async function savePost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const saved = await one(ctx.deps.query,
    `INSERT INTO post_saves (user_id, post_id, created_at) SELECT $1, p.id, $3 FROM posts p WHERE p.id = $2
     ON CONFLICT (user_id, post_id) DO NOTHING RETURNING post_id`,
    [ctx.user.id, id, ctx.now.toISOString()]);
  if (!saved && !await one(ctx.deps.query, "SELECT id FROM posts WHERE id = $1", [id])) {throw notFound();}
  return noContent(ctx.rid);
}

async function unsavePost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  await query(ctx.deps.query, "DELETE FROM post_saves WHERE user_id = $1 AND post_id = $2", [ctx.user.id, id]);
  return noContent(ctx.rid);
}

export const dispatchPosts = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/me/posts" && method === "GET") {return listOwnedPosts(ctx, OWN_POSTS);}
  if (path === "/api/v1/me/saved-posts" && method === "GET") {return listOwnedPosts(ctx, SAVED_POSTS);}
  if (path === "/api/v1/me/commented-posts" && method === "GET") {return listOwnedPosts(ctx, COMMENTED_POSTS);}
  if (path === "/api/v1/posts" && method === "GET") {return listPosts(ctx);}
  if (path === "/api/v1/posts" && method === "POST") {return createPost(ctx);}
  const comments = path.match(/^\/api\/v1\/posts\/([^/]+)\/comments$/);
  if (comments && method === "GET") {return listComments(ctx, comments[1]);}
  if (comments && method === "POST") {return createComment(ctx, comments[1]);}
  const save = path.match(/^\/api\/v1\/posts\/([^/]+)\/save$/);
  if (save && method === "POST") {return savePost(ctx, save[1]);}
  if (save && method === "DELETE") {return unsavePost(ctx, save[1]);}
  const post = path.match(/^\/api\/v1\/posts\/([^/]+)$/);
  if (post && method === "GET") {return getPost(ctx, post[1]);}
  return null;
};
