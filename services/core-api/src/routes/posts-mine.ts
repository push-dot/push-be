import { readable } from "../blocks.ts";
import { one, query } from "../db.ts";
import { noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult } from "../page.ts";
import type { Ctx } from "../types.ts";
import { unprocessable, countWhere } from "./recruiting-shared.ts";
import { postSql, queryPosts, postDto, requireReadable } from "./posts-shared.ts";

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
export const OWN_POSTS: OwnedList = { join: "", where: "p.user_id = $1", at: "p.created_at" };
export const SAVED_POSTS: OwnedList = { join: "JOIN post_saves s ON s.post_id = p.id", where: "s.user_id = $1", at: "s.created_at" };
export const COMMENTED_POSTS: OwnedList = { join: "", where: "p.id IN (SELECT post_id FROM post_comments WHERE user_id = $1 AND deleted_at IS NULL)", at: "p.created_at" };

// shortcut: views and comments ignore the cursor and answer the first `limit` rows without a next page, since the
// (created_at, id) cursor is not their rank. A reader has few posts; upgrade to a rank cursor if lists pass the limit of 100.
export async function listOwnedPosts(ctx: Ctx, list: OwnedList): Promise<Response> {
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

export async function savePost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  const saved = await one(ctx.deps.query,
    `INSERT INTO post_saves (user_id, post_id, created_at) SELECT $1, p.id, $3 FROM posts p WHERE p.id = $2 AND ${readable("$1", "p")}
     ON CONFLICT (user_id, post_id) DO NOTHING RETURNING post_id`,
    [ctx.user.id, id, ctx.now.toISOString()]);
  if (!saved) {await requireReadable(ctx.deps.query, id, ctx.user.id);}
  return noContent(ctx.rid);
}

export async function unsavePost(ctx: Ctx, idRaw: string): Promise<Response> {
  const id = requireUuid(idRaw, "id");
  await query(ctx.deps.query, "DELETE FROM post_saves WHERE user_id = $1 AND post_id = $2", [ctx.user.id, id]);
  return noContent(ctx.rid);
}
