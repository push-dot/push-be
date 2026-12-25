import { hiddenNow, readable } from "../blocks.ts";
import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import { queryForms, searchFields } from "../hangul.ts";
import { asBool, codePoints, data, fieldError, HttpError, jsonList, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Query, Row } from "../db.ts";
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
  afterResponse,
  koreanDay,
  assertSearchCursor,
  stampSearchCursor,
} from "./recruiting-shared.ts";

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

const editedAtOf = (row: Row): string | null => (row.edited_at === null || row.edited_at === undefined ? null : ts(row.edited_at));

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
    editedAt: editedAtOf(row),
    hidden: asBool(row.hidden),
  };
}

// viewer is the SQL placeholder of the reading user; a guest id matches no post_saves row, so saved is false.
const postSql = (viewer: string): string => `p.id, p.user_id, ${AUTHOR_COLS}, p.category, p.title, p.body, p.image_keys, p.view_count, p.created_at, p.edited_at, ${hiddenNow("p")} AS hidden,
  (SELECT count(*)::int FROM post_comments c WHERE c.post_id = p.id AND c.deleted_at IS NULL AND ${readable(viewer, "c")}) AS comment_count,
  EXISTS (SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ${viewer}) AS saved
  FROM posts p JOIN users u ON u.id = p.user_id AND ${NOT_DELETING} AND ${readable(viewer, "p")}${AUTHOR_JOINS}`;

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

// The checks of a post's and a comment's fields, the same for creating and editing.
const POST_SERVER_FIELDS = ["userId", "createdAt", "id", "viewCount", "author"];
const categoryOf = (value: unknown): string => {
  if (typeof value !== "string" || !POST_CATEGORIES.has(value)) {throw unprocessable("category", "unsupported category");}
  return value;
};
const titleOf = (value: unknown): string => textOf(value, "title", 1, 100);
const postBodyOf = (value: unknown): string => textOf(value, "body", 1, 5000);
const commentBodyOf = (value: unknown): string => textOf(value, "body", 1, 1000);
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
  const id = crypto.randomUUID();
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

// Something further down the thread that this reader can still read.
const readableBelow = (reader: string): string => `EXISTS (
  WITH RECURSIVE under(id, user_id, deleted_at, hidden_at, hidden_until) AS (
    SELECT r.id, r.user_id, r.deleted_at, r.hidden_at, r.hidden_until FROM post_comments r WHERE r.parent_id = c.id
    UNION ALL SELECT r.id, r.user_id, r.deleted_at, r.hidden_at, r.hidden_until FROM post_comments r JOIN under ON r.parent_id = under.id)
  SELECT 1 FROM under WHERE under.deleted_at IS NULL AND ${readable(reader, "under")})`;

// A deleted comment with replies stays as a place for them; nothing about who wrote it leaves the server.
function commentDto(row: Row) {
  const deleted = (row.deleted_at !== null && row.deleted_at !== undefined) || asBool(row.unreadable);
  return {
    id: String(row.id),
    author: authorDto(deleted ? {} : row),
    body: deleted ? "삭제된 댓글이에요" : String(row.body ?? ""),
    parentId: (row.parent_id === null || row.parent_id === undefined) || row.parent_id === "" ? null : String(row.parent_id),
    createdAt: ts(row.created_at),
    editedAt: deleted ? null : editedAtOf(row),
    hidden: !deleted && asBool(row.hidden),
    deleted,
  };
}

async function listComments(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const post = await one(ctx.deps.query, `SELECT id FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`, [id, ctx.user.id]);
  if (!post) {throw notFound();}
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [id, ctx.user.id];
  let sql = `SELECT c.id, c.user_id, ${AUTHOR_COLS}, c.body, c.created_at, c.deleted_at, c.edited_at, to_jsonb(c) ->> 'parent_id' AS parent_id,
      NOT ${readable("$2", "c")} AS unreadable, ${hiddenNow("c")} AS hidden
    FROM post_comments c JOIN users u ON u.id = c.user_id${AUTHOR_JOINS} WHERE c.post_id = $1
      AND (${readable("$2", "c")} OR ${readableBelow("$2")})`;
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (c.created_at, c.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY c.created_at DESC, c.id DESC LIMIT $${params.length}`;
  const rows = await queryPosts(ctx, sql, params);
  const mapped = rows.rows.map((row) => ({
    item: commentDto(row),
    createdAt: row.created_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

async function createComment(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const post = await one(ctx.deps.query, `SELECT id, user_id, title, ${hiddenNow("posts")} AS hidden FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`, [id, ctx.user.id]);
  if (!post) {throw notFound();}
  const body = await readObject(ctx.request);
  const text = commentBodyOf(body.body);
  let parentId: string | null = null;
  if ((body.parentId !== null && body.parentId !== undefined) && body.parentId !== "") {
    parentId = requireUuid(String(body.parentId), "parentId");
  }
  const commentId = crypto.randomUUID();
  const now = ctx.now.toISOString();
  // The post row lock orders this against a delete, so a reply never loses its place.
  const parentAuthor = await inTransactionOf(ctx, async (q) => {
    await lockPost(q, id);
    let author = "";
    if (parentId) {
      const parent = await one(q,
        `SELECT id, user_id FROM post_comments WHERE id = $1 AND post_id = $2 AND deleted_at IS NULL AND ${readable("$3", "post_comments")}`,
        [parentId, id, ctx.user.id]);
      if (!parent) {throw notFound();}
      author = String(parent.user_id);
    }
    await query(q,
      "INSERT INTO post_comments (id, post_id, user_id, body, created_at, parent_id) VALUES ($1,$2,$3,$4,$5,$6)",
      [commentId, id, ctx.user.id, text, now, parentId]);
    return author;
  });
  await notify(ctx, String(post.user_id), "COMMENT", "새 댓글", text, { kind: "post", id, commentId });
  if (parentAuthor && !asBool(post.hidden)) {await notify(ctx, parentAuthor, "COMMENT", "답글을 남겼어요", text, { kind: "post", id, commentId });}
  return data(201, {
    id: commentId,
    author: authorDto(await authorRowOf(ctx)),
    body: text,
    parentId,
    createdAt: ts(now),
    editedAt: null,
    hidden: false,
    deleted: false,
  }, ctx.rid);
}

const inTransactionOf = <T>(ctx: Ctx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);

const lockPost = async (q: Query, id: string): Promise<Row> => {
  const post = await one(q, "SELECT id, user_id FROM posts WHERE id = $1 FOR UPDATE", [id]);
  if (!post) {throw notFound();}
  return post;
};

// The comment text also waits in the queued notify jobs of a post.
const BLANK_NOTIFY_JOBS = `UPDATE ai_jobs SET payload = payload || '{"body":""}'::jsonb
    || CASE WHEN payload ? 'pushBody' THEN '{"pushBody":""}'::jsonb ELSE '{}'::jsonb END
  WHERE type = 'notify' AND payload->>'kind' = 'COMMENT' AND payload->'target'->>'kind' = 'post' AND payload->'target'->>'id' = $1`;

// A repeat of the POST still gets its stored answer, so nothing is created again; only the text is gone from it.
const BLANK_COMMENT_ANSWERS = `UPDATE idempotency_keys SET response_body = convert_to(jsonb_set(convert_from(response_body, 'UTF8')::jsonb, '{data,body}', '""')::text, 'UTF8')
  WHERE method = 'POST' AND lower(path) = $1 AND response_status = 201`;

const BLANK_POST_ANSWERS = `UPDATE idempotency_keys SET response_body = convert_to(jsonb_set(jsonb_set(convert_from(response_body, 'UTF8')::jsonb, '{data,title}', '""'), '{data,body}', '""')::text, 'UTF8')
  WHERE user_id = $1 AND method = 'POST' AND path = '/api/v1/posts' AND response_status = 201
    AND convert_from(response_body, 'UTF8')::jsonb->'data'->>'id' = $2`;

const ONE_COMMENT_ANSWER = `${BLANK_COMMENT_ANSWERS} AND user_id = $2 AND convert_from(response_body, 'UTF8')::jsonb->'data'->>'id' = $3`;

// What the caller cannot read answers as a thing that does not exist.
const requireReadable = async (q: Query, postId: string, reader: string): Promise<void> => {
  if (!await one(q, `SELECT id FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`, [postId, reader])) {throw notFound();}
};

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

async function deleteComment(ctx: Ctx, idRaw: string, commentRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id").toLowerCase();
  const commentId = requireUuid(commentRaw, "commentId").toLowerCase();
  await inTransactionOf(ctx, async (q) => {
    const post = await lockPost(q, id);
    const comment = await one(q,
      `SELECT c.user_id, c.body, c.created_at::text AS created_at, c.parent_id, p.user_id AS parent_author
       FROM post_comments c LEFT JOIN post_comments p ON p.id = c.parent_id
       WHERE c.id = $1 AND c.post_id = $2 AND c.deleted_at IS NULL`,
      [commentId, id]);
    if (!comment) {throw notFound();}
    if (String(comment.user_id) !== ctx.user.id) {
      await requireReadable(q, id, ctx.user.id);
      if (!await one(q, `SELECT id FROM post_comments WHERE id = $1 AND ${readable("$2", "post_comments")}`, [commentId, ctx.user.id])) {throw notFound();}
      throw new HttpError(403, "FORBIDDEN", "not your comment");
    }
    if (await one(q, "SELECT id FROM post_comments WHERE parent_id = $1 LIMIT 1", [commentId])) {
      await query(q, "UPDATE post_comments SET body = '', deleted_at = $2 WHERE id = $1", [commentId, ctx.now.toISOString()]);
    } else {
      await query(q, "DELETE FROM post_comments WHERE id = $1", [commentId]);
      let parentId = comment.parent_id;
      while (parentId) {
        const parent = await one(q,
          `DELETE FROM post_comments p WHERE p.id = $1 AND p.deleted_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM post_comments r WHERE r.parent_id = p.id) RETURNING p.parent_id`,
          [parentId]);
        parentId = parent?.parent_id ?? null;
      }
    }
    // Notices written before commentId are found by post, text and time, for the two people who got them.
    const told = [post.user_id, comment.parent_author].flatMap((user) => (user ? [String(user)] : []));
    await query(q,
      `DELETE FROM notifications WHERE type = 'COMMENT' AND target->>'id' = $1 AND target->>'kind' = 'post'
         AND (target->>'commentId' = $2 OR (target->>'commentId' IS NULL AND user_id = ANY($3::uuid[]) AND body = $4
           AND created_at BETWEEN $5::timestamptz - interval '60 seconds' AND $5::timestamptz + interval '60 seconds'))`,
      [id, commentId, told, comment.body, comment.created_at]);
    await query(q,
      `${BLANK_NOTIFY_JOBS} AND (payload->'target'->>'commentId' = $2 OR (payload->'target'->>'commentId' IS NULL
         AND payload->>'userId' = ANY($3::text[]) AND payload->>'body' = $4
         AND (payload->>'createdAt')::timestamptz BETWEEN $5::timestamptz - interval '60 seconds' AND $5::timestamptz + interval '60 seconds'))`,
      [id, commentId, told, comment.body, comment.created_at]);
    await query(q, ONE_COMMENT_ANSWER, [`/api/v1/posts/${id}/comments`, ctx.user.id, commentId]);
  });
  return noContent(ctx.rid);
}

// Only a repeat of the POST stores an answer (handler.ts): a PATCH has none of its own to blank.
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

async function editComment(ctx: Ctx, idRaw: string, commentRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id").toLowerCase();
  const commentId = requireUuid(commentRaw, "commentId").toLowerCase();
  const body = await readObject(ctx.request);
  const row = await inTransactionOf(ctx, async (q) => {
    await lockPost(q, id);
    await requireReadable(q, id, ctx.user.id);
    const read = () => one(q,
      `SELECT c.id, c.user_id, ${AUTHOR_COLS}, c.body, c.created_at, c.edited_at, ${hiddenNow("c")} AS hidden, to_jsonb(c) ->> 'parent_id' AS parent_id
       FROM post_comments c JOIN users u ON u.id = c.user_id${AUTHOR_JOINS}
       WHERE c.id = $1 AND c.post_id = $2 AND c.deleted_at IS NULL AND ${readable("$3", "c")}`,
      [commentId, id, ctx.user.id]);
    const comment = await read();
    if (!comment) {throw notFound();}
    if (String(comment.user_id) !== ctx.user.id) {throw new HttpError(403, "FORBIDDEN", "not your comment");}
    const text = commentBodyOf(body.body);
    if (text === String(comment.body)) {return comment;}
    await query(q, "UPDATE post_comments SET body = $2, edited_at = $3 WHERE id = $1", [commentId, text, ctx.now.toISOString()]);
    // Nobody is told again; what was already told, or waits to be, follows the new text.
    await query(q,
      "UPDATE notifications SET body = $3 WHERE type = 'COMMENT' AND target->>'kind' = 'post' AND target->>'id' = $1 AND target->>'commentId' = $2",
      [id, commentId, text]);
    await query(q,
      `UPDATE ai_jobs SET payload = payload || jsonb_build_object('body', $3::text)
           || CASE WHEN payload ? 'pushBody' THEN jsonb_build_object('pushBody', $3::text) ELSE '{}'::jsonb END
       WHERE type = 'notify' AND payload->>'kind' = 'COMMENT' AND payload->'target'->>'kind' = 'post'
         AND payload->'target'->>'id' = $1 AND payload->'target'->>'commentId' = $2`,
      [id, commentId, text]);
    await query(q, ONE_COMMENT_ANSWER, [`/api/v1/posts/${id}/comments`, ctx.user.id, commentId]);
    return { ...comment, body: text, edited_at: ctx.now.toISOString() };
  });
  return data(200, commentDto(row), ctx.rid);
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
const COMMENTED_POSTS: OwnedList = { join: "", where: "p.id IN (SELECT post_id FROM post_comments WHERE user_id = $1 AND deleted_at IS NULL)", at: "p.created_at" };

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
    `INSERT INTO post_saves (user_id, post_id, created_at) SELECT $1, p.id, $3 FROM posts p WHERE p.id = $2 AND ${readable("$1", "p")}
     ON CONFLICT (user_id, post_id) DO NOTHING RETURNING post_id`,
    [ctx.user.id, id, ctx.now.toISOString()]);
  if (!saved) {await requireReadable(ctx.deps.query, id, ctx.user.id);}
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
