import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, asBool, data, fieldError, requireUuid, sha256Hex, uuid5Url } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { queued, sendNotification } from "../push/notify.ts";
import type { Notice } from "../push/notify.ts";
import type { Ctx } from "../types.ts";
import { plainLine } from "./bots.ts";
import { isJsonObject, readObject } from "./recruiting-shared.ts";
import { runEventTriggers } from "./event-wakeups.ts";
import { routineJobOutcome } from "./routine-outcomes.ts";
import { runProposedFollowups, runRoutines } from "./routines.ts";
import { switchedOff, termsSql } from "../switches.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const sameSecret = async (left: string, right: string): Promise<boolean> => {
  const a = await sha256Hex(left);
  const b = await sha256Hex(right);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {diff |= a.charCodeAt(i) ^ b.charCodeAt(i);}
  return diff === 0;
};

export const requireJob = async (ctx: Ctx): Promise<void> => {
  const expected = ctx.env.INTERNAL_JOB_TOKEN?.trim() ?? "";
  if (!expected) {throw new HttpError(503, "NOT_CONFIGURED", "internal job token is not configured");}
  const header = ctx.request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!(await sameSecret(token, expected))) {throw new HttpError(401, "UNAUTHENTICATED", "missing bearer token");}
};

// $2 is the member whose job ran: in a company conversation that may be any member, and the
// notice and its opt-out are theirs.
const THREAD = `SELECT c.bot_id, c.company_id, b.notifications_muted, COALESCE(b.display_name, s.display_name) AS display_name,
    s.last_message_preview, s.card_title, s.unread, COALESCE(us.notify_ai_done, true) AS allowed
  FROM conversations c
  LEFT JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
  LEFT JOIN bot_state_v s ON s.bot_id = b.id
  LEFT JOIN user_settings us ON us.user_id = $2
  WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (c.company_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = c.company_id AND m.user_id = $2)))`;

export const CLAIM = `INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ($1, $2::timestamptz)
  ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key`;

type Outcome = "done" | "waiting" | "failed";

// A Bot's done title names the Bot (see botDoneTitle).
const BOT_TITLES: Record<Exclude<Outcome, "done">, string> = {
  waiting: "승인할 작업이 있어요",
  failed: "답을 만들지 못했어요",
};

const AGENT_TITLES: Record<Exclude<Outcome, "done">, string> = {
  waiting: "에이전트가 확인을 기다려요",
  failed: "에이전트가 작업을 마치지 못했어요",
};

const outcomeOf = (value: unknown): Outcome => {
  if (value === undefined || value === null || value === "done") {return "done";}
  if (value === "waiting" || value === "failed") {return value;}
  throw fieldError("outcome", "must be done, waiting or failed");
};

const HANGUL_FIRST = 0xAC_00;
const HANGUL_COUNT = 11_172;
const BATCHIM_STEP = 28;

/** The name with its subject particle: 이 after a final consonant or a name ending in Bot (read 봇), else 가. */
export const withSubject = (name: string): string => {
  const syllable = (name.codePointAt(name.length - 1) ?? 0) - HANGUL_FIRST;
  if (syllable >= 0 && syllable < HANGUL_COUNT) {return `${name}${syllable % BATCHIM_STEP === 0 ? "가" : "이"}`;}
  return `${name}${/bot$/i.test(name) ? "이" : "가"}`;
};

/** "<name> Bot이 답했어요": a name already ending in 봇 or Bot is not given a second one. */
const botDoneTitle = (name: unknown): string => {
  const text = String(name ?? "").trim();
  const label = !text ? "Bot" : text.endsWith("봇") || text.endsWith("Bot") ? text : `${text} Bot`;
  return `${withSubject(label)} 답했어요`;
};

const alreadyRead = (value: unknown): boolean => value === false || value === "f" || value === "false";

// One statement per kind: pick due rows, skip opted-out users, and claim the dedupe key so a rerun sends nothing twice.
const claimed = (due: string): string => `WITH due AS (${due}), claimed AS (
  INSERT INTO notification_dedupes (dedupe_key, created_at) SELECT dedupe_key, $2::timestamptz FROM due ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key
) SELECT due.user_id, due.id, due.title FROM due JOIN claimed USING (dedupe_key)`;

const DUE_DEADLINES = claimed(`SELECT b.user_id, p.id, p.title, 'deadline:' || b.user_id || ':' || p.id || ':' || $1 AS dedupe_key
    FROM bookmarks b JOIN job_postings p ON p.id = b.posting_id LEFT JOIN user_settings s ON s.user_id = b.user_id
    WHERE p.deadline = $1::date AND p.closed_at IS NULL AND COALESCE(s.notify_deadline, true)`);

const DUE_REMINDERS = claimed(`SELECT e.user_id, e.id, e.title, 'remind:' || e.id AS dedupe_key
    FROM calendar_events e LEFT JOIN user_settings s ON s.user_id = e.user_id
    WHERE e.remind_at IS NOT NULL AND e.remind_at <= $1::timestamptz AND e.remind_at > $3::timestamptz AND connection_consented(e.user_id, e.source) AND COALESCE(s.notify_deadline, true)`);

// One row per user and posting: a bookmark or an application the user has not submitted yet. The push bot is
// the delivery target, so its mute and the user's deadline setting decide whether the row leaves the query.
const BRIEFING_DEADLINES = `SELECT x.user_id, p.id, p.title, p.id::text AS source_id, 'posting' AS source_kind,
      pb.id AS bot_id, c.id AS conversation_id
    FROM (
      SELECT bk.user_id, bk.posting_id FROM users u0 JOIN bookmarks bk ON bk.user_id = u0.id
      UNION
      SELECT a.user_id, j.source_posting_id AS posting_id
      FROM applications a JOIN jobs j ON j.id = a.job_id
      WHERE a.stage IN ('DISCOVERED', 'PREPARING', 'READY') AND j.source_posting_id IS NOT NULL
    ) x
    JOIN job_postings p ON p.id = x.posting_id AND p.deadline = $1::date AND p.closed_at IS NULL
    JOIN bots pb ON pb.user_id = x.user_id AND pb.kind = 'push' AND pb.deleted_at IS NULL AND NOT pb.notifications_muted
    JOIN users u ON u.id = x.user_id AND u.deletion_requested_at IS NULL
    LEFT JOIN user_settings s ON s.user_id = x.user_id
    LEFT JOIN LATERAL (
      SELECT id FROM conversations WHERE bot_id = pb.id ORDER BY created_at LIMIT 1
    ) c ON true
    WHERE COALESCE(s.notify_deadline, true)
      AND EXISTS (SELECT 1 FROM job_postings src WHERE src.id = p.id)`;

const BRIEFING_INTERVIEWS = `SELECT e.user_id, e.id, e.title, e.starts_at, e.id::text AS source_id,
      'calendar_event' AS source_kind, pb.id AS bot_id, c.id AS conversation_id
    FROM users u
    JOIN calendar_events e ON e.user_id = u.id AND e.type = 'INTERVIEW'
      AND e.starts_at >= $1::timestamptz AND e.starts_at < $2::timestamptz
      AND connection_consented(e.user_id, e.source)
    JOIN bots pb ON pb.user_id = u.id AND pb.kind = 'push' AND pb.deleted_at IS NULL AND NOT pb.notifications_muted
    LEFT JOIN user_settings s ON s.user_id = u.id
    LEFT JOIN LATERAL (
      SELECT id FROM conversations WHERE bot_id = pb.id ORDER BY created_at LIMIT 1
    ) c ON true
    WHERE u.deletion_requested_at IS NULL AND COALESCE(s.notify_deadline, true)
      AND EXISTS (SELECT 1 FROM calendar_events src WHERE src.id = e.id)`;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const kstClock = (value: unknown): string => {
  const at = value instanceof Date ? value : new Date(String(value));
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(11, 16);
};

type BriefingFact = {
  sourceKind: "posting" | "calendar_event";
  sourceId: string;
  title: string;
  line: string;
};

type Briefing = {
  botId: string;
  conversationId: string | null;
  facts: Array<BriefingFact>;
};

const sourceKey = (kind: string, id: string): string => `${kind}:${id}`;

/** N-56: a fact only reaches the card when its source row still exists. */
export const verifyBriefingSources = async (
  q: Query,
  facts: ReadonlyArray<BriefingFact>,
): Promise<Array<BriefingFact>> => {
  const postingIds = [...new Set(facts.flatMap((f) => (f.sourceKind === "posting" ? [f.sourceId] : [])))];
  const eventIds = [...new Set(facts.flatMap((f) => (f.sourceKind === "calendar_event" ? [f.sourceId] : [])))];
  const rows = await query(q,
    `SELECT id::text AS id, 'posting' AS kind FROM job_postings WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT id::text AS id, 'calendar_event' AS kind FROM calendar_events WHERE id = ANY($2::uuid[])`,
    [postingIds, eventIds]);
  const found = new Set(rows.rows.map((row) => sourceKey(String(row.kind), String(row.id))));
  return facts.filter((fact) => fact.sourceId && found.has(sourceKey(fact.sourceKind, fact.sourceId)));
};

export type BriefingCard = {
  type: "result";
  source: "briefing";
  heading: string;
  title: string;
  summary: string;
  bullets: Array<string>;
  sid: string;
  sources: Array<{ kind: string; id: string }>;
};

export const briefingResultCard = (facts: ReadonlyArray<BriefingFact>): BriefingCard => {
  const first = facts[0]?.title ?? "";
  return {
    type: "result",
    source: "briefing",
    heading: "오늘 챙길 일이 있어요",
    title: first,
    summary: `${facts.length}건`,
    bullets: facts.map((fact) => fact.line),
    sid: crypto.randomUUID(),
    sources: facts.map((fact) => ({ kind: fact.sourceKind, id: fact.sourceId })),
  };
};

export const runBriefings = async (ctx: Ctx): Promise<number> => {
  const kstNow = new Date(ctx.now.getTime() + KST_OFFSET_MS);
  if (kstNow.getUTCHours() < 8) {return 0;}
  const kstDay = utcDay(kstNow, 0);
  const deadlineDay = utcDay(kstNow, 3);
  const tomorrow = new Date(`${kstDay}T00:00:00+09:00`).getTime() + DAY_MS;
  const nowIso = ctx.now.toISOString();
  const [deadlines, interviews] = await Promise.all([
    query(ctx.deps.query, BRIEFING_DEADLINES, [deadlineDay]),
    query(ctx.deps.query, BRIEFING_INTERVIEWS, [new Date(tomorrow).toISOString(), new Date(tomorrow + DAY_MS).toISOString()]),
  ]);
  const byUser = new Map<string, Briefing>();
  const bucketFor = (row: Row): Briefing => {
    const userId = String(row.user_id);
    const existing = byUser.get(userId);
    if (existing) {return existing;}
    const created: Briefing = {
      botId: String(row.bot_id),
      conversationId: row.conversation_id === null || row.conversation_id === undefined ? null : String(row.conversation_id),
      facts: [],
    };
    byUser.set(userId, created);
    return created;
  };
  for (const row of deadlines.rows) {
    const title = plainLine(String(row.title ?? ""));
    bucketFor(row).facts.push({
      sourceKind: "posting",
      sourceId: String(row.source_id ?? row.id),
      title,
      line: `- ${title}`,
    });
  }
  for (const row of interviews.rows) {
    const title = `${kstClock(row.starts_at)} ${plainLine(String(row.title ?? ""))}`;
    bucketFor(row).facts.push({
      sourceKind: "calendar_event",
      sourceId: String(row.source_id ?? row.id),
      title,
      line: `- ${title}`,
    });
  }
  if (!byUser.size) {return 0;}
  return claimedSend(ctx, async (scoped) => {
    const q = scoped.deps.query;
    let sent = 0;
    for (const [userId, briefing] of byUser) {
      const claim = await one(q, CLAIM, [`briefing:${userId}:${kstDay}`, nowIso]);
      if (!claim) {continue;}
      const facts = await verifyBriefingSources(q, briefing.facts);
      if (facts.length === 0) {continue;}
      const deadlineFacts = facts.filter((fact) => fact.sourceKind === "posting");
      const interviewFacts = facts.filter((fact) => fact.sourceKind === "calendar_event");
      for (const fact of deadlineFacts) {
        await one(q, CLAIM, [`deadline:${userId}:${fact.sourceId}:${deadlineDay}`, nowIso]);
      }
      const parts: Array<string> = [];
      if (deadlineFacts.length) {
        parts.push(["마감 3일 전", ...deadlineFacts.map((fact) => fact.line)].join("\n"));
      }
      if (interviewFacts.length) {
        parts.push(["내일 면접", ...interviewFacts.map((fact) => fact.line)].join("\n"));
      }
      const items = facts.map((fact) => fact.title);
      const first = items[0] ?? "";
      if (briefing.conversationId) {
        const jobId = await uuid5Url(`briefing:${userId}:${kstDay}`);
        const messageId = await uuid5Url(`push:chat:${jobId}:assistant`);
        const card = briefingResultCard(facts);
        await query(q,
          `INSERT INTO chat_jobs (id, user_id, conversation_id, payload, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, 'DONE', $5, $5)`,
          [jobId, userId, briefing.conversationId,
            JSON.stringify({ origin: "briefing", sourceIds: card.sources }), nowIso]);
        await query(q,
          "INSERT INTO chat_events (job_id, type, payload, created_at) VALUES ($1, 'result', $2::jsonb, $3)",
          [jobId, JSON.stringify(card), nowIso]);
        await query(q,
          "INSERT INTO messages (id, user_id, conversation_id, role, text, attachments, operation_id, created_at) VALUES ($1, $2, $3, 'ASSISTANT', $4, '[]'::jsonb, NULL, $5::timestamptz)",
          [messageId, userId, briefing.conversationId, `오늘 챙길 일이에요.\n\n${parts.join("\n\n")}`, nowIso]);
      }
      await sendNotification(scoped, {
        userId,
        type: "AI_DONE",
        title: "오늘 챙길 일이 있어요",
        body: first,
        pushBody: `${items.length}건: ${first} 외`,
        target: { kind: "bot", id: briefing.botId },
        app: "push-bot",
        source: "bot",
      });
      sent += 1;
    }
    return sent;
  });
};

// A company bot watches its posting and its company: a close after the bot was made, and open postings of the
// same company made after the bot (a draft counts once it is published) that the user has no bot for yet. A bot
// without a posting has no known company (bots.company_id is unused since 0053) and gets no new-posting alerts.
// `watch:baseline`, claimed on the first run, is when watching began, so the first run announces nothing older.
// A close is claimed once per user and posting. New postings are one row per user and company: the key
// `watch:new:<user>:<company>` holds the newest posting announced, and a run claims it only by moving it forward,
// so each run reads and writes at most 500 small rows and every user hears once per company per run. Closes go
// first: they look back only 2 days, so a backlog of new postings must not push them out of that window.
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
      AND COALESCE(p.status, 'OPEN') = 'OPEN' AND p.closed_at IS NULL
      AND p.created_at > $3::timestamptz AND p.created_at > base.at
      AND p.created_at > GREATEST(b.created_at, base.at, $3::timestamptz, COALESCE(w.created_at, '-infinity'))
      AND NOT EXISTS (SELECT 1 FROM bots own WHERE own.user_id = b.user_id AND own.posting_id = p.id AND own.deleted_at IS NULL)
    GROUP BY b.user_id, src.company_id
  ), batch AS (
    SELECT c.* FROM (SELECT * FROM closes UNION ALL SELECT * FROM news) c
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
      userId: String(row.user_id), type: "AI_DONE", title: "공고가 마감됐어요", body: title,
      pushBody: `${title} 공고가 마감됐어요`, target: { kind: "posting", id: String(row.id) },
    };
  }
  if (count <= 1) {
    return {
      userId: String(row.user_id), type: "AI_DONE", title: "새 공고가 올라왔어요", body: title,
      pushBody: `${name}에 새 공고가 올라왔어요: ${title}`, target: { kind: "posting", id: String(row.id) },
    };
  }
  const line = `${name}에 새 공고 ${count}개가 올라왔어요`;
  return {
    userId: String(row.user_id), type: "AI_DONE", title: "새 공고가 올라왔어요", body: line,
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
        title: "할 일을 확인해 주세요",
        body: String(row.title ?? ""),
        target: { kind: "bot_task", id: String(row.id) },
      });
    });
    if (id) {sent += 1;}
  }
  return sent;
};

const utcDay = (moment: Date, shiftDays: number): string => {
  const day = new Date(Date.UTC(moment.getUTCFullYear(), moment.getUTCMonth(), moment.getUTCDate() + shiftDays));
  return day.toISOString().slice(0, 10);
};

/** The user stopped this job, but its worker was already ending and still reports it. */
const stoppedByUser = async (ctx: Ctx, jobId: string): Promise<boolean> =>
  (await one(ctx.deps.query, "SELECT status FROM ai_jobs WHERE id = $1", [jobId]))?.status === "CANCELLED";

export const recordAiDone = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const body = await readObject(ctx.request);
  const userId = requireUuid(String(body.userId ?? ""), "userId");
  const conversationId = requireUuid(String(body.conversationId ?? ""), "conversationId");
  const jobId = requireUuid(String(body.jobId ?? ""), "jobId");
  const outcome = outcomeOf(body.outcome);
  if (await stoppedByUser(ctx, jobId)) {return data(201, { id: null }, ctx.rid);}
  // A run that ends with a card is over too: the answer to the card is a new job.
  const suppress = await routineJobOutcome(ctx, jobId, outcome === "failed" ? "failed" : "done");
  if (suppress && outcome === "failed") {return data(201, { id: null }, ctx.rid);}
  const row = await one(ctx.deps.query, THREAD, [conversationId, userId]);
  // A failure adds no message, so the read marker cannot tell whether the user saw it.
  const seen = outcome !== "failed" && alreadyRead(row?.unread);
  if (!row || !asBool(row.allowed) || asBool(row.notifications_muted) || seen) {
    return data(201, { id: null }, ctx.rid);
  }
  const botId = (row.bot_id === null || row.bot_id === undefined) || row.bot_id === "" ? "" : String(row.bot_id);
  const company = row.company_id !== null && row.company_id !== undefined;
  if (!botId && !company && outcome !== "done") {return data(201, { id: null }, ctx.rid);}
  const key = outcome === "done" ? `ai-done:${jobId}` : `ai-${outcome}:${jobId}`;
  const title = botId ? (outcome === "done" ? botDoneTitle(row.display_name) : BOT_TITLES[outcome])
    : outcome !== "done" ? AGENT_TITLES[outcome]
    : ((body.title === null || body.title === undefined) || body.title === "" ? "AI 작업이 끝났어요" : String(body.title));
  if (title.length > 200) {throw fieldError("title", "must be at most 200 characters");}
  const notice: Notice = {
    userId,
    type: "AI_DONE",
    title,
    body: !botId || outcome === "failed" ? "" : plainLine(String((outcome === "waiting" ? row.card_title : row.last_message_preview) ?? "")),
    target: botId ? { kind: "bot", id: botId } : { kind: "conversation", id: conversationId },
    conversationId,
  };
  if (botId) {notice.pushBody = outcome === "failed" ? plainLine(String(row.display_name ?? "")) || "Bot" : notice.body;}
  const id = await claimedSend(ctx, async (scoped) => {
    const claim = await one(scoped.deps.query, CLAIM, [key, ctx.now.toISOString()]);
    return claim ? sendNotification(scoped, notice) : null;
  });
  return data(201, { id }, ctx.rid);
};

/**
 * O-107: the ai worker already wrote the notification row in its completion
 * transaction. Claim doc-done:<job> and enqueue the push for that same row;
 * the notify worker sees the id and only delivers it.
 */
export const recordDocDone = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const body = await readObject(ctx.request);
  const userId = requireUuid(String(body.userId ?? ""), "userId");
  const jobId = requireUuid(String(body.jobId ?? ""), "jobId");
  const notificationId = requireUuid(String(body.notificationId ?? ""), "notificationId");
  const title = String(body.title ?? "").trim();
  if (!title || title.length > 200) {throw fieldError("title", "must be 1 to 200 characters");}
  const text = String(body.body ?? "");
  if (text.length > 1000) {throw fieldError("body", "must be at most 1000 characters");}
  const target = body.target;
  if (!isJsonObject(target)) {throw fieldError("target", "must be an object");}
  if (await stoppedByUser(ctx, jobId)) {return data(201, { id: null }, ctx.rid);}
  const id = await claimedSend(ctx, async (scoped) => {
    const claim = await one(scoped.deps.query, CLAIM, [`doc-done:${jobId}`, ctx.now.toISOString()]);
    if (!claim) {return null;}
    return sendNotification(scoped, {
      id: notificationId,
      userId,
      type: "AI_DONE",
      title,
      body: text,
      target,
    });
  });
  return data(201, { id }, ctx.rid);
};


// With the redis queue a send only writes a notify job, so claim and send share one transaction and a crash rolls
// both back for the next run. Otherwise a send is an Expo push a rollback cannot take back, so each claim commits first.
export const claimedSend = async <T>(ctx: Ctx, work: (scoped: Ctx) => Promise<T>): Promise<T> => {
  const transaction = ctx.deps.transaction;
  if (!queued(ctx) || !transaction) {return work(ctx);}
  return kickAfterCommit(() => transaction((q) => work({ ...ctx, deps: { ...ctx.deps, query: q } })));
};

const claimAndSend = async (ctx: Ctx, claim: (q: Query) => Promise<Array<Notice>>): Promise<number> => claimedSend(ctx, async (scoped) => {
  const notices = await claim(scoped.deps.query);
  for (const notice of notices) {await sendNotification(scoped, notice);}
  return notices.length;
});

export const runNotificationJobs = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const nowIso = ctx.now.toISOString();
  // The briefing claims its postings' deadline keys first, so the deadline step below cannot push them again.
  let briefings = 0;
  try {
    briefings = await runBriefings(ctx);
  } catch (error) {
    console.error(JSON.stringify({ briefingError: errorForLog(error) }));
  }
  const deadlineDay = utcDay(ctx.now, 3);
  const lookback = new Date(ctx.now.getTime() - 2 * DAY_MS).toISOString();
  const deadlines = await claimAndSend(ctx, async (q) => (await query(q, DUE_DEADLINES, [deadlineDay, nowIso])).rows.map((row) => {
    const title = String(row.title ?? "");
    return { userId: String(row.user_id), type: "DEADLINE", title, body: title, target: { kind: "posting", id: String(row.id) } };
  }));
  const reminders = await claimAndSend(ctx, async (q) => (await query(q, DUE_REMINDERS, [nowIso, nowIso, lookback])).rows.map((row) => (
    { userId: String(row.user_id), type: "DEADLINE", title: String(row.title ?? ""), body: "", target: { kind: "calendar", id: String(row.id) } }
  )));
  // Deadlines and reminders are claimed and sent before the watch runs, so a failing watch cannot drop them.
  let watched = 0;
  try {
    watched = await claimAndSend(ctx, async (q) => watchNotices(
      (await query(q, DUE_WATCH, [nowIso, lookback, new Date(ctx.now.getTime() - 30 * DAY_MS).toISOString()])).rows));
  } catch (error) {
    console.error(JSON.stringify({ postingWatchError: errorForLog(error) }));
  }
  const checks = !switchedOff(ctx.env, "BOT_CHECKS_ENABLED");
  let taskReminders = 0;
  try {
    if (checks) {taskReminders = await runTaskReminders(ctx);}
  } catch (error) {
    // Before migration 0130 the table is absent; the rest of the hourly run still counts.
    console.error(JSON.stringify({ taskReminderError: errorForLog(error) }));
  }
  let routines = 0;
  try {
    if (checks) {routines = await runRoutines(ctx);}
  } catch (error) {
    console.error(JSON.stringify({ routineError: errorForLog(error) }));
  }
  let followups = 0;
  try {
    if (checks) {followups = await runProposedFollowups(ctx);}
  } catch (error) {
    console.error(JSON.stringify({ followupError: errorForLog(error) }));
  }
  let eventWakes = 0;
  try {
    if (checks) {eventWakes = await runEventTriggers(ctx);}
  } catch (error) {
    console.error(JSON.stringify({ eventTriggerError: errorForLog(error) }));
  }
  const counts = { briefings, deadlines, reminders, watched };
  if (taskReminders > 0) {Object.assign(counts, { taskReminders });}
  if (routines > 0) {Object.assign(counts, { routines });}
  if (followups > 0) {Object.assign(counts, { followups });}
  if (eventWakes > 0) {Object.assign(counts, { eventWakes });}
  return data(200, counts, ctx.rid);
};

/** The dispatcher's call when a follow-up's time has come; the hourly run stays for one it lost. */
const runDueFollowups = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const followups = switchedOff(ctx.env, "BOT_CHECKS_ENABLED") ? 0 : await runProposedFollowups(ctx);
  return data(200, { followups }, ctx.rid);
};

export const dispatchNotificationJobs = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === "/api/v1/internal/notifications/ai-done") {return recordAiDone(ctx);}
  if (path === "/api/v1/internal/notifications/doc-done") {return recordDocDone(ctx);}
  if (path === "/api/v1/internal/notifications/run") {return runNotificationJobs(ctx);}
  if (path === "/api/v1/internal/notifications/followups-due") {return runDueFollowups(ctx);}
  return null;
};
