import { hiddenNow, readable } from "../blocks.ts";
import { one, query } from "../db.ts";
import { asBool, data, HttpError, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Row } from "../db.ts";
import type { Ctx } from "../types.ts";
import { requestLang, said } from "../reply-lang.ts";
import type { Lang } from "../reply-lang.ts";
import { notFound, readObject, textOf, notify } from "./recruiting-shared.ts";
import { authorDto, editedAtOf, AUTHOR_COLS, AUTHOR_JOINS, queryPosts, inTransactionOf, lockPost, authorRowOf, requireReadable, BLANK_NOTIFY_JOBS } from "./posts-shared.ts";

const commentBodyOf = (value: unknown): string => textOf(value, "body", 1, 1000);

// Something further down the thread that this reader can still read.
const readableBelow = (reader: string): string => `EXISTS (
  WITH RECURSIVE under(id, user_id, deleted_at, hidden_at, hidden_until) AS (
    SELECT r.id, r.user_id, r.deleted_at, r.hidden_at, r.hidden_until FROM post_comments r WHERE r.parent_id = c.id
    UNION ALL SELECT r.id, r.user_id, r.deleted_at, r.hidden_at, r.hidden_until FROM post_comments r JOIN under ON r.parent_id = under.id)
  SELECT 1 FROM under WHERE under.deleted_at IS NULL AND ${readable(reader, "under")})`;

// A deleted comment with replies stays as a place for them; nothing about who wrote it leaves the server.
function commentDto(row: Row, lang: Lang) {
  const deleted = (row.deleted_at !== null && row.deleted_at !== undefined) || asBool(row.unreadable);
  return {
    id: String(row.id),
    author: authorDto(deleted ? {} : row),
    body: deleted ? said({ ko: "삭제된 댓글이에요", en: "This comment was deleted" }, lang) : String(row.body ?? ""),
    parentId: (row.parent_id === null || row.parent_id === undefined) || row.parent_id === "" ? null : String(row.parent_id),
    createdAt: ts(row.created_at),
    editedAt: deleted ? null : editedAtOf(row),
    hidden: !deleted && asBool(row.hidden),
    deleted,
  };
}

export async function listComments(ctx: Ctx, idRaw: string): Promise<Response> {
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
    item: commentDto(row, requestLang(ctx)),
    createdAt: row.created_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

export async function createComment(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const post = await one(ctx.deps.query, `SELECT id, user_id, title, ${hiddenNow("posts")} AS hidden FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`, [id, ctx.user.id]);
  if (!post) {throw notFound();}
  const body = await readObject(ctx.request);
  const text = commentBodyOf(body.body);
  let parentId: string | null = null;
  if ((body.parentId !== null && body.parentId !== undefined) && body.parentId !== "") {
    parentId = requireUuid(String(body.parentId), "parentId");
  }
  const commentId = ctx.rowId ?? crypto.randomUUID();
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
  await notify(ctx, String(post.user_id), "COMMENT", { ko: "새 댓글", en: "New comment" }, text, { kind: "post", id, commentId });
  if (parentAuthor && !asBool(post.hidden)) {await notify(ctx, parentAuthor, "COMMENT", { ko: "답글을 남겼어요", en: "New reply to your comment" }, text, { kind: "post", id, commentId });}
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

// A repeat of the POST still gets its stored answer, so nothing is created again; only the text is gone from it.
export const BLANK_COMMENT_ANSWERS = `UPDATE idempotency_keys SET response_body = convert_to(jsonb_set(convert_from(response_body, 'UTF8')::jsonb, '{data,body}', '""')::text, 'UTF8')
  WHERE method = 'POST' AND lower(path) = $1 AND response_status = 201`;

const ONE_COMMENT_ANSWER = `${BLANK_COMMENT_ANSWERS} AND user_id = $2 AND convert_from(response_body, 'UTF8')::jsonb->'data'->>'id' = $3`;

export async function deleteComment(ctx: Ctx, idRaw: string, commentRaw: string): Promise<Response> {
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

export async function editComment(ctx: Ctx, idRaw: string, commentRaw: string): Promise<Response> {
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
  return data(200, commentDto(row, requestLang(ctx)), ctx.rid);
}
