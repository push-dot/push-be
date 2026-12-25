import { hiddenNow, readable } from "../blocks.ts";
import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import { asBool, jsonList } from "../http.ts";
import { ts } from "../page.ts";
import type { Query, Row } from "../db.ts";
import type { Ctx } from "../types.ts";
import { VERIFIED_COMPANY_NAME, liveVerificationJoin } from "./company-verification.ts";
import { notFound, imageUrl, NOT_DELETING } from "./recruiting-shared.ts";

const COMPANY_COLS = `co.name AS company_name, CASE WHEN u.is_employer THEN co.logo_key END AS logo_key, ${VERIFIED_COMPANY_NAME} AS verified_company_name`;
const COMPANY_JOINS = " LEFT JOIN company_members cm ON cm.user_id = u.id LEFT JOIN companies co ON co.id = cm.company_id";
export const AUTHOR_COLS = `u.display_name, u.is_employer, (SELECT pr.avatar_key FROM profiles pr LEFT JOIN user_settings ps ON ps.user_id = pr.user_id WHERE pr.user_id = u.id AND COALESCE(ps.profile_public, true)) AS avatar_key, ${COMPANY_COLS}`;
export const AUTHOR_JOINS = `${COMPANY_JOINS} ${liveVerificationJoin("u.id")}`;

const textOrNull = (value: unknown): string | null => (value === null || value === undefined || value === "" ? null : String(value));

export const authorDto = (row: Row) => {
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

export const editedAtOf = (row: Row): string | null => (row.edited_at === null || row.edited_at === undefined ? null : ts(row.edited_at));

export function postDto(row: Row) {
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
export const postSql = (viewer: string): string => `p.id, p.user_id, ${AUTHOR_COLS}, p.category, p.title, p.body, p.image_keys, p.view_count, p.created_at, p.edited_at, ${hiddenNow("p")} AS hidden,
  (SELECT count(*)::int FROM post_comments c WHERE c.post_id = p.id AND c.deleted_at IS NULL AND ${readable(viewer, "c")}) AS comment_count,
  EXISTS (SELECT 1 FROM post_saves ps WHERE ps.post_id = p.id AND ps.user_id = ${viewer}) AS saved
  FROM posts p JOIN users u ON u.id = p.user_id AND ${NOT_DELETING} AND ${readable(viewer, "p")}${AUTHOR_JOINS}`;

const AUTHOR_SQL = `SELECT u.id AS user_id, ${AUTHOR_COLS} FROM users u${AUTHOR_JOINS} WHERE u.id = $1`;

const withoutCompanyJoin = (sql: string): string => sql
  .replaceAll(COMPANY_COLS, "NULL::text AS company_name, NULL::text AS logo_key, NULL::text AS verified_company_name")
  .replaceAll(COMPANY_JOINS, "");

export const queryPosts = async (ctx: Ctx, sql: string, params: Array<unknown>) => {
  try {
    return await query(ctx.deps.query, sql, params);
  } catch (error) {
    if (!sql.includes("company_members") || !(isMissingRelation(error) || isUndefinedColumn(error))) {throw error;}
    const fallback = withoutCompanyJoin(sql);
    if (fallback === sql || fallback.includes("company_members") || fallback.includes("companies")) {throw error;}
    return query(ctx.deps.query, fallback, params);
  }
};

export const onePost = async (ctx: Ctx, sql: string, params: Array<unknown>) => {
  const result = await queryPosts(ctx, sql, params);
  return result.rows[0] ?? null;
};

export const authorRowOf = async (ctx: Ctx): Promise<Row> => {
  const row = await onePost(ctx, AUTHOR_SQL, [ctx.user.id]);
  return { is_employer: ctx.user.accountType === "EMPLOYER", ...row, user_id: ctx.user.id, display_name: ctx.user.displayName };
};

export const inTransactionOf = <T>(ctx: Ctx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);

export const lockPost = async (q: Query, id: string): Promise<Row> => {
  const post = await one(q, "SELECT id, user_id FROM posts WHERE id = $1 FOR UPDATE", [id]);
  if (!post) {throw notFound();}
  return post;
};

// The comment text also waits in the queued notify jobs of a post.
export const BLANK_NOTIFY_JOBS = `UPDATE ai_jobs SET payload = payload || '{"body":""}'::jsonb
    || CASE WHEN payload ? 'pushBody' THEN '{"pushBody":""}'::jsonb ELSE '{}'::jsonb END
  WHERE type = 'notify' AND payload->>'kind' = 'COMMENT' AND payload->'target'->>'kind' = 'post' AND payload->'target'->>'id' = $1`;

// What the caller cannot read answers as a thing that does not exist.
export const requireReadable = async (q: Query, postId: string, reader: string): Promise<void> => {
  if (!await one(q, `SELECT id FROM posts WHERE id = $1 AND ${readable("$2", "posts")}`, [postId, reader])) {throw notFound();}
};
