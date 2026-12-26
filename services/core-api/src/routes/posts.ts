import { readable } from "../blocks.ts";
import { isMissingRelation, one, query } from "../db.ts";
import { queryForms, searchFields } from "../hangul.ts";
import { codePoints, data, fieldError, HttpError, jsonList, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult } from "../page.ts";
import type { Ctx } from "../types.ts";
import { unprocessable, notFound, readObject, rejectFields, textOf, imageKeyOf, countWhere, relevance, searchSortMode, afterResponse, koreanDay, assertSearchCursor, stampSearchCursor } from "./recruiting-shared.ts";
import { postSql, queryPosts, postDto, authorRowOf, onePost, inTransactionOf, lockPost, requireReadable, BLANK_NOTIFY_JOBS } from "./posts-shared.ts";
import { BLANK_COMMENT_ANSWERS, listComments, createComment, deleteComment, editComment } from "./posts-comments.ts";
import { listOwnedPosts, OWN_POSTS, SAVED_POSTS, COMMENTED_POSTS, savePost, unsavePost } from "./posts-mine.ts";

const GUEST_ID = "00000000-0000-0000-0000-000000000000";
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

// The checks of a post's and a comment's fields, the same for creating and editing.
const POST_SERVER_FIELDS = ["userId", "createdAt", "id", "viewCount", "author"];
const categoryOf = (value: unknown): string => {
  if (typeof value !== "string" || !POST_CATEGORIES.has(value)) {throw unprocessable("category", "unsupported category");}
  return value;
};
const titleOf = (value: unknown): string => textOf(value, "title", 1, 100);
const postBodyOf = (value: unknown): string => textOf(value, "body", 1, 5000);
const imageKeysOf = (value: unknown): Array<string> => {
  const imageKeys = value ?? [];
  if (!Array.isArray(imageKeys) || imageKeys.length > 4) {throw fieldError("imageKeys", "at most 4 images");}
  return imageKeys.map((key) => imageKeyOf(key, "imageKeys")).filter((key): key is string => (key !== null && key !== undefined));
};

async function createPost(ctx: Ctx): Promise<Response> {
  const body = await readObject(ctx.request);
  rejectFields(body, POST_SERVER_FIELDS);
  const category = categoryOf(body.category);
  const title = titleOf(body.title);
  const text = postBodyOf(body.body);
  const keys = imageKeysOf(body.imageKeys);
  const fields = searchFields(`${title}\n${text}`);
  const id = ctx.rowId ?? crypto.randomUUID();
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    `INSERT INTO posts (id, user_id, category, title, body, image_keys, view_count, search_text, search_choseong, search_jamo, created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,0,$7,$8,$9,$10)`,
    [id, ctx.user.id, category, title, text, JSON.stringify(keys), fields.text, fields.choseong, fields.jamo, now]);
  const author = await authorRowOf(ctx);
  return data(201, postDto({
    ...author, id, category, title, body: text,
    image_keys: keys, view_count: 0, comment_count: 0, saved: false, created_at: now,
  }), ctx.rid);
}

// One reader once a Korean day, its author never. A guest has no user row.
const recordPostView = async (ctx: Ctx, postId: string): Promise<void> => {
  if (ctx.user.id === GUEST_ID) {return;}
  try {
    const inserted = await one(ctx.deps.query,
      `INSERT INTO post_views (user_id, post_id, viewed_on) SELECT $1, p.id, $3::date FROM posts p WHERE p.id = $2 AND p.user_id <> $1
       ON CONFLICT DO NOTHING RETURNING post_id`,
      [ctx.user.id, postId, koreanDay(ctx.now)]);
    if (inserted) {await query(ctx.deps.query, "UPDATE posts SET view_count = view_count + 1 WHERE id = $1", [postId]);}
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
  }
};

async function getPost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const full = await onePost(ctx, "SELECT " + postSql("$2") + " WHERE p.id = $1", [id, ctx.user.id]);
  if (!full) {throw notFound();}
  // The answer carries the count as it was before this read.
  await afterResponse(ctx, recordPostView(ctx, id));
  return data(200, postDto(full), ctx.rid);
}

const BLANK_POST_ANSWERS = `UPDATE idempotency_keys SET response_body = convert_to(jsonb_set(jsonb_set(convert_from(response_body, 'UTF8')::jsonb, '{data,title}', '""'), '{data,body}', '""')::text, 'UTF8')
  WHERE user_id = $1 AND method = 'POST' AND path = '/api/v1/posts' AND response_status = 201
    AND convert_from(response_body, 'UTF8')::jsonb->'data'->>'id' = $2`;

async function deletePost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id").toLowerCase();
  await inTransactionOf(ctx, async (q) => {
    const post = await lockPost(q, id);
    if (String(post.user_id) !== ctx.user.id) {
      await requireReadable(q, id, ctx.user.id);
      throw new HttpError(403, "FORBIDDEN", "not your post");
    }
    await query(q, "DELETE FROM notifications WHERE type = 'COMMENT' AND target->>'id' = $1 AND target->>'kind' = 'post'", [id]);
    await query(q, BLANK_NOTIFY_JOBS, [id]);
    await query(q, BLANK_COMMENT_ANSWERS, [`/api/v1/posts/${id}/comments`]);
    await query(q, BLANK_POST_ANSWERS, [ctx.user.id, id]);
    // Comments and saves go by their foreign keys, the pictures by the posts_release_image trigger.
    await query(q, "DELETE FROM posts WHERE id = $1", [id]);
  });
  return noContent(ctx.rid);
}

// Only a repeat of the POST stores an answer (idempotency-answers.ts): a PATCH has none of its own to blank.
async function editPost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id").toLowerCase();
  const body = await readObject(ctx.request);
  await inTransactionOf(ctx, async (q) => {
    await lockPost(q, id);
    const post = await one(q,
      `SELECT user_id, category, title, body, image_keys FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`,
      [id, ctx.user.id]);
    if (!post) {throw notFound();}
    if (String(post.user_id) !== ctx.user.id) {throw new HttpError(403, "FORBIDDEN", "not your post");}
    rejectFields(body, POST_SERVER_FIELDS);
    if (["category", "title", "body", "imageKeys"].every((field) => body[field] === undefined)) {
      throw new HttpError(400, "VALIDATION_ERROR", "nothing to change");
    }
    const before = { category: String(post.category), title: String(post.title), body: String(post.body), keys: jsonList(post.image_keys).map(String) };
    const after = {
      category: body.category === undefined ? before.category : categoryOf(body.category),
      title: body.title === undefined ? before.title : titleOf(body.title),
      body: body.body === undefined ? before.body : postBodyOf(body.body),
      keys: body.imageKeys === undefined ? before.keys : imageKeysOf(body.imageKeys),
    };
    if (JSON.stringify(after) === JSON.stringify(before)) {return;}
    const fields = searchFields(`${after.title}\n${after.body}`);
    await query(q,
      `UPDATE posts SET category = $2, title = $3, body = $4, image_keys = $5::jsonb, search_text = $6, search_choseong = $7, search_jamo = $8,
         edited_at = $9 WHERE id = $1`,
      [id, after.category, after.title, after.body, JSON.stringify(after.keys), fields.text, fields.choseong, fields.jamo, ctx.now.toISOString()]);
    if (after.title !== before.title || after.body !== before.body) {await query(q, BLANK_POST_ANSWERS, [ctx.user.id, id]);}
  });
  const full = await onePost(ctx, "SELECT " + postSql("$2") + " WHERE p.id = $1", [id, ctx.user.id]);
  if (!full) {throw notFound();}
  return data(200, postDto(full), ctx.rid);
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
  const comment = path.match(/^\/api\/v1\/posts\/([^/]+)\/comments\/([^/]+)$/);
  if (comment && method === "DELETE") {return deleteComment(ctx, comment[1], comment[2]);}
  if (comment && method === "PATCH") {return editComment(ctx, comment[1], comment[2]);}
  const save = path.match(/^\/api\/v1\/posts\/([^/]+)\/save$/);
  if (save && method === "POST") {return savePost(ctx, save[1]);}
  if (save && method === "DELETE") {return unsavePost(ctx, save[1]);}
  const post = path.match(/^\/api\/v1\/posts\/([^/]+)$/);
  if (post && method === "GET") {return getPost(ctx, post[1]);}
  if (post && method === "DELETE") {return deletePost(ctx, post[1]);}
  if (post && method === "PATCH") {return editPost(ctx, post[1]);}
  return null;
};
