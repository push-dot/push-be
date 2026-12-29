import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { sendNotification } from "../push/notify.ts";
import type { Notice } from "../push/notify.ts";
import type { Ctx } from "../types.ts";
import { termsSql } from "../switches.ts";
import { claimedSend, CLAIM } from "./notification-briefing.ts";
import { companyStays } from "./recruiting-shared.ts";

// A company bot watches its posting and its company: a close after the bot was made, and open postings of the
// same company made after the bot (a draft counts once it is published) that the user has no bot for yet. A bot
// without a posting has no known company (bots.company_id is unused since 0053) and gets no new-posting alerts.
// `watch:baseline`, claimed on the first run, is when watching began, so the first run announces nothing older.
// A close is claimed once per user and posting. New postings are one row per user and company: the key
// `watch:new:<user>:<company>` holds the newest posting announced, and a run claims it only by moving it forward,
// so each run reads and writes at most 500 small rows and every user hears once per company per run. Closes go
// first: they look back only 2 days, so a backlog of new postings must not push them out of that window.
// `cand` is MATERIALIZED: without planner statistics its join to users can run the aggregation once per user.
export const DUE_WATCH = `WITH mark AS (
    INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ('watch:baseline', $1::timestamptz) ON CONFLICT (dedupe_key) DO NOTHING
  ), base AS (
    SELECT COALESCE((SELECT created_at FROM notification_dedupes WHERE dedupe_key = 'watch:baseline'), $1::timestamptz) AS at
  ), closes AS (
    SELECT b.user_id, min(b.id::text) AS bot_id, min(b.display_name) AS display_name, p.id, p.title, p.closed_at AS at, 1 AS n,
      'closed' AS change, 'watch:closed:' || b.user_id || ':' || p.id AS dedupe_key
    FROM bots b JOIN job_postings p ON p.id = b.posting_id CROSS JOIN base
    WHERE b.kind = 'company' AND b.deleted_at IS NULL AND NOT b.notifications_muted
      AND p.closed_at > GREATEST(b.created_at, base.at, $2::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM notification_dedupes d WHERE d.dedupe_key = 'watch:closed:' || b.user_id || ':' || p.id)
    GROUP BY b.user_id, p.id, p.title, p.closed_at
  ), news AS (
    SELECT b.user_id, min(b.id::text) AS bot_id, min(b.display_name) AS display_name,
      (array_agg(p.id ORDER BY p.created_at DESC))[1] AS id, (array_agg(p.title ORDER BY p.created_at DESC))[1] AS title,
      max(p.created_at) AS at, count(DISTINCT p.id)::int AS n, 'new' AS change, 'watch:new:' || b.user_id || ':' || src.company_id AS dedupe_key
    FROM bots b JOIN job_postings src ON src.id = b.posting_id AND src.company_id IS NOT NULL CROSS JOIN base
    JOIN job_postings p ON p.company_id = src.company_id
    LEFT JOIN notification_dedupes w ON w.dedupe_key = 'watch:new:' || b.user_id || ':' || src.company_id
    WHERE b.kind = 'company' AND b.deleted_at IS NULL AND NOT b.notifications_muted
      AND COALESCE(p.status, 'OPEN') = 'OPEN' AND p.closed_at IS NULL AND ${companyStays("p.company_id")}
      AND p.created_at > $3::timestamptz AND p.created_at > base.at
      AND p.created_at > GREATEST(b.created_at, base.at, $3::timestamptz, COALESCE(w.created_at, '-infinity'))
      AND NOT EXISTS (SELECT 1 FROM bots own WHERE own.user_id = b.user_id AND own.posting_id = p.id AND own.deleted_at IS NULL)
    GROUP BY b.user_id, src.company_id
  ), cand AS MATERIALIZED (SELECT * FROM closes UNION ALL SELECT * FROM news
  ), batch AS (
    SELECT c.* FROM cand c
    JOIN users u ON u.id = c.user_id AND u.deletion_requested_at IS NULL
    LEFT JOIN user_settings s ON s.user_id = c.user_id
    WHERE COALESCE(s.notify_ai_done, true)
    ORDER BY c.change = 'closed' DESC, c.at, c.dedupe_key LIMIT 500
  ), claimed AS (
    INSERT INTO notification_dedupes (dedupe_key, created_at)
    SELECT dedupe_key, CASE WHEN change = 'new' THEN at ELSE $1::timestamptz END FROM batch
    ON CONFLICT (dedupe_key) DO UPDATE SET created_at = EXCLUDED.created_at
      WHERE notification_dedupes.dedupe_key LIKE 'watch:new:%' AND notification_dedupes.created_at < EXCLUDED.created_at
    RETURNING dedupe_key
  ) SELECT batch.user_id, batch.bot_id, batch.display_name, batch.id, batch.title, batch.change, batch.n
    FROM batch JOIN claimed USING (dedupe_key)`;

/** One notice per row: a close, or the new postings of one company for one user (newest first). */
export const watchNotices = (rows: ReadonlyArray<Row>): Array<Notice> => rows.map((row) => {
  const title = String(row.title ?? "");
  const name = String(row.display_name ?? "").trim();
  const count = Number(row.n ?? 1);
  if (row.change === "closed") {
    return {
      userId: String(row.user_id), type: "AI_DONE",
      title: { ko: "공고가 마감됐어요", en: "Job posting closed" }, body: title,
      pushBody: { ko: `${title} 공고가 마감됐어요`, en: `${title} is closed` },
      target: { kind: "posting", id: String(row.id) },
    };
  }
  if (count <= 1) {
    return {
      userId: String(row.user_id), type: "AI_DONE",
      title: { ko: "새 공고가 올라왔어요", en: "New job posting" }, body: title,
      pushBody: { ko: `${name}에 새 공고가 올라왔어요: ${title}`, en: `New at ${name}: ${title}` },
      target: { kind: "posting", id: String(row.id) },
    };
  }
  const line = { ko: `${name}에 새 공고 ${count}개가 올라왔어요`, en: `${count} new job postings at ${name}` };
  return {
    userId: String(row.user_id), type: "AI_DONE",
    title: { ko: "새 공고가 올라왔어요", en: "New job posting" }, body: line,
    pushBody: line, target: { kind: "bot", id: String(row.bot_id) },
  };
});

const dueWaitingTasks = (ctx: Ctx): string => `SELECT id, user_id, title, waiting_since FROM bot_tasks
  WHERE status = 'waiting' AND waiting_since IS NOT NULL
    AND waiting_since <= $1::timestamptz - interval '3 days'
    AND ${termsSql(ctx.env, ctx.now, "bot_tasks.user_id")}
  ORDER BY waiting_since LIMIT 500`;

/**
 * O-92: one re-check push per waiting episode. The key carries waiting_since, so
 * leaving and re-entering waiting starts a new episode; hourly reruns do not repeat.
 */
export const runTaskReminders = async (ctx: Ctx): Promise<number> => {
  const due = await query(ctx.deps.query, dueWaitingTasks(ctx), [ctx.now.toISOString()]);
  let sent = 0;
  for (const row of due.rows) {
    const waitingSince = new Date(String(row.waiting_since)).getTime();
    const key = `task-waiting:${String(row.id)}:${waitingSince}`;
    const id = await claimedSend(ctx, async (scoped) => {
      const claim = await one(scoped.deps.query, CLAIM, [key, ctx.now.toISOString()]);
      if (!claim) {return null;}
      return sendNotification(scoped, {
        userId: String(row.user_id),
        type: "AI_DONE",
        title: { ko: "할 일을 확인해 주세요", en: "Check your to-do" },
        body: String(row.title ?? ""),
        target: { kind: "bot_task", id: String(row.id) },
      });
    });
    if (id) {sent += 1;}
  }
  return sent;
};
