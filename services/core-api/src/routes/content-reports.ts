import { isBlockedBetween, hasBlocked } from "../blocks.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { codePoints, data, fieldError, rateLimited, requireUuid } from "../http.ts";
import type { Ctx } from "../types.ts";
import { notFound, readObject } from "./recruiting-shared.ts";

const REASONS = ["spam", "abuse", "sexual", "privacy", "impersonation", "other"];
const NOTE_MAX = 500;
const MAX_PER_DAY = 20;
const KST_MS = 9 * 60 * 60_000;
const DAY_MINUTES = 24 * 60;

// Per kind: the author of a thing that exists, and the insert that reads the copy in the same statement.
const AUTHOR_LIVES = "JOIN users u ON u.id = t.user_id AND u.deletion_requested_at IS NULL";
const COMMENT_FROM = `FROM post_comments t ${AUTHOR_LIVES}
  JOIN posts p ON p.id = t.post_id JOIN users pu ON pu.id = p.user_id AND pu.deletion_requested_at IS NULL
  WHERE t.id = $1 AND t.deleted_at IS NULL`;
const TARGETS = {
  post: {
    author: `SELECT t.user_id AS author, t.user_id AS above FROM posts t ${AUTHOR_LIVES} WHERE t.id = $1`,
    copy: `t.user_id, t.title, t.body, t.image_keys FROM posts t ${AUTHOR_LIVES} WHERE t.id = $1`,
  },
  comment: {
    author: `SELECT t.user_id AS author, p.user_id AS above ${COMMENT_FROM}`,
    copy: `t.user_id, NULL, t.body, '[]'::jsonb ${COMMENT_FROM}`,
  },
  user: {
    author: "SELECT t.id AS author, t.id AS above FROM users t WHERE t.id = $1 AND t.deletion_requested_at IS NULL",
    copy: `t.id, t.display_name, pr.intro, CASE WHEN pr.avatar_key IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(pr.avatar_key) END
      FROM users t LEFT JOIN profiles pr ON pr.user_id = t.id WHERE t.id = $1 AND t.deletion_requested_at IS NULL`,
  },
};
type Kind = keyof typeof TARGETS;
const isKind = (value: unknown): value is Kind => typeof value === "string" && Object.hasOwn(TARGETS, value);

const noteOf = (raw: unknown): string | null => {
  if (raw === undefined || raw === null) {return null;}
  if (typeof raw !== "string") {throw fieldError("note", "must be a string");}
  if (codePoints(raw) > NOTE_MAX) {throw fieldError("note", `must be at most ${NOTE_MAX} characters`);}
  return raw.trim() === "" ? null : raw;
};

/** Content the reader cannot see cannot be reported; a person can, unless they blocked the reader. */
const hidden = async (q: Query, kind: Kind, reader: string, author: string, above: string): Promise<boolean> => {
  if (kind === "user") {return hasBlocked(q, author, reader);}
  return await isBlockedBetween(q, reader, author) || await isBlockedBetween(q, reader, above);
};

const reportedToday = async (q: Query, reporter: string, now: Date): Promise<number> => {
  const midnight = Math.floor((now.getTime() + KST_MS) / 86_400_000) * 86_400_000 - KST_MS;
  const row = await one(q, "SELECT count(*)::int AS n FROM content_reports WHERE reporter_id = $1 AND created_at >= $2",
    [reporter, new Date(midnight).toISOString()]);
  return Number(row?.n ?? 0);
};

const reportContent = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const kind = body.targetType;
  if (!isKind(kind)) {throw fieldError("targetType", `must be one of ${Object.keys(TARGETS).join(", ")}`);}
  const targetId = requireUuid(String(body.targetId ?? ""), "targetId");
  const reason = body.reason;
  if (typeof reason !== "string" || !REASONS.includes(reason)) {throw fieldError("reason", `must be one of ${REASONS.join(", ")}`);}
  const note = noteOf(body.note);
  const me = ctx.user.id;

  const outcome = await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    // One report of a person at a time: the day's count and the "once per thing" answer stay true.
    await query(q, "SELECT pg_advisory_xact_lock(hashtextextended('content-report:' || $1::text, 0))", [me]);
    const earlier = async () => one(q, "SELECT id FROM content_reports WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3", [me, kind, targetId]);
    const first = await earlier();
    if (first) {return { status: 200, id: String(first.id) };}
    const thing = await one(q, TARGETS[kind].author, [targetId]);
    if (!thing || await hidden(q, kind, me, String(thing.author), String(thing.above))) {throw notFound();}
    if (String(thing.author) === me) {throw fieldError("targetId", "cannot report yourself");}
    if (await reportedToday(q, me, ctx.now) >= MAX_PER_DAY) {
      throw rateLimited(ctx.now.getTime() + KST_MS, "too many reports", { reason: "TOO_MANY_REPORTS", maxPerDay: MAX_PER_DAY }, DAY_MINUTES);
    }
    const inserted = await one(q,
      `INSERT INTO content_reports (reporter_id, target_type, target_id, reason, note, created_at, reported_user_id, copy_title, copy_body, image_keys)
       SELECT $2, $3, $1, $4, $5, $6, ${TARGETS[kind].copy}
       ON CONFLICT (reporter_id, target_type, target_id) DO NOTHING RETURNING id`,
      [targetId, me, kind, reason, note, ctx.now.toISOString()]);
    if (!inserted) {throw notFound();}
    return { status: 201, id: String(inserted.id) };
  });
  if (outcome.status === 201) {
    console.info(JSON.stringify({ event: "content_report_created", reportId: outcome.id, targetType: kind, reason }));
  }
  return data(outcome.status, { id: outcome.id }, ctx.rid);
};

export const dispatchContentReports = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/me/content-reports" && ctx.request.method === "POST") {return reportContent(ctx);}
  return null;
};
