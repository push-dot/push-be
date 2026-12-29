import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { errorForLog } from "../error-log.ts";
import { uuid5Url } from "../http.ts";
import { langOf } from "../reply-lang.ts";
import type { Lang } from "../reply-lang.ts";
import { clockIn, dayStart, SEOUL, zoneSql } from "../zone.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { queued, sendNotification } from "../push/notify.ts";
import type { Ctx } from "../types.ts";
import { plainLine } from "./bots.ts";
import { companyStays } from "./recruiting-shared.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;

export const CLAIM = `INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ($1, $2::timestamptz)
  ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key`;

// One row per user and posting: a bookmark or an application the user has not submitted yet. The push bot is
// the delivery target, so its mute and the user's deadline setting decide whether the row leaves the query.
// Starts from the postings due that day: the lateral part reads only their bookmarks and applications.
export const BRIEFING_DEADLINES = `SELECT x.user_id, p.id, p.title, p.id::text AS source_id, 'posting' AS source_kind,
      pb.id AS bot_id, c.id AS conversation_id, u.locale
    FROM job_postings p
    CROSS JOIN LATERAL (
      SELECT bk.user_id FROM users u0 JOIN bookmarks bk ON bk.user_id = u0.id WHERE bk.posting_id = p.id
      UNION
      SELECT a.user_id FROM jobs j JOIN applications a ON a.job_id = j.id
      WHERE j.source_posting_id = p.id AND a.stage IN ('DISCOVERED', 'PREPARING', 'READY')
    ) x
    JOIN bots pb ON pb.user_id = x.user_id AND pb.kind = 'push' AND pb.deleted_at IS NULL AND NOT pb.notifications_muted
    JOIN users u ON u.id = x.user_id AND u.deletion_requested_at IS NULL
    LEFT JOIN user_settings s ON s.user_id = x.user_id
    LEFT JOIN LATERAL (
      SELECT id FROM conversations WHERE bot_id = pb.id ORDER BY created_at LIMIT 1
    ) c ON true
    WHERE p.deadline = $1::date AND p.closed_at IS NULL AND ${companyStays("p.company_id")} AND COALESCE(s.notify_deadline, true)
      AND ${zoneSql("u")} = $2`;

const BRIEFING_INTERVIEWS = `SELECT e.user_id, e.id, e.title, e.starts_at, e.id::text AS source_id,
      'calendar_event' AS source_kind, pb.id AS bot_id, c.id AS conversation_id, u.locale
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
      AND EXISTS (SELECT 1 FROM calendar_events src WHERE src.id = e.id)
      AND ${zoneSql("u")} = $3`;

const kstClock = (value: unknown, zone: string): string => {
  const at = value instanceof Date ? value : new Date(String(value));
  return clockIn(at, zone).toISOString().slice(11, 16);
};

const clockLabel = (value: unknown, zone: string, lang: Lang): string => {
  if (lang !== "en") {return kstClock(value, zone);}
  const at = value instanceof Date ? value : new Date(String(value));
  const clock = clockIn(at, zone);
  const hour = clock.getUTCHours();
  const minute = String(clock.getUTCMinutes()).padStart(2, "0");
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const label = `${hour12}:${minute} ${hour < 12 ? "AM" : "PM"}`;
  return zone === SEOUL ? `${label} Korean time,` : label;
};

const localeOf = (row: Row): Lang => {
  const locale = row.locale;
  return langOf(null, locale === null || locale === undefined ? null : String(locale));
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
  lang: Lang;
};

const sourceKey = (kind: string, id: string): string => `${kind}:${id}`;

/** N-56: a fact only reaches the card when its source row still exists. */
const verifyBriefingSources = async (
  q: Query,
  facts: ReadonlyArray<BriefingFact>,
): Promise<Array<BriefingFact>> => {
  const postingIds = [...new Set(facts.flatMap((f) => (f.sourceKind === "posting" ? [f.sourceId] : [])))];
  const eventIds = [...new Set(facts.flatMap((f) => (f.sourceKind === "calendar_event" ? [f.sourceId] : [])))];
  const rows = await query(q,
    `SELECT id::text AS id, 'posting' AS kind FROM job_postings p WHERE id = ANY($1::uuid[]) AND ${companyStays("p.company_id")}
     UNION ALL
     SELECT id::text AS id, 'calendar_event' AS kind FROM calendar_events WHERE id = ANY($2::uuid[])`,
    [postingIds, eventIds]);
  const found = new Set(rows.rows.map((row) => sourceKey(String(row.kind), String(row.id))));
  return facts.filter((fact) => fact.sourceId && found.has(sourceKey(fact.sourceKind, fact.sourceId)));
};

type BriefingCard = {
  type: "result";
  source: "briefing";
  heading: string;
  title: string;
  summary: string;
  bullets: Array<string>;
  sid: string;
  sources: Array<{ kind: string; id: string }>;
};

const briefingResultCard = (facts: ReadonlyArray<BriefingFact>, lang: Lang): BriefingCard => {
  const first = facts[0]?.title ?? "";
  const count = facts.length;
  return {
    type: "result",
    source: "briefing",
    heading: lang === "en" ? "For today" : "오늘 챙길 일이 있어요",
    title: lang === "en" ? "For today" : first,
    summary: lang === "en" ? (count === 1 ? "1 item" : `${count} items`) : `${count}건`,
    bullets: facts.map((fact) => fact.line),
    sid: crypto.randomUUID(),
    sources: facts.map((fact) => ({ kind: fact.sourceKind, id: fact.sourceId })),
  };
};

const briefZone = async (ctx: Ctx, zone: string): Promise<number> => {
  const clock = clockIn(ctx.now, zone);
  if (clock.getUTCHours() < 8) {return 0;}
  const day = utcDay(clock, 0);
  const deadlineDay = utcDay(clock, 3);
  const nowIso = ctx.now.toISOString();
  const [deadlines, interviews] = await Promise.all([
    query(ctx.deps.query, BRIEFING_DEADLINES, [deadlineDay, zone]),
    query(ctx.deps.query, BRIEFING_INTERVIEWS, [dayStart(ctx.now, zone, 1).toISOString(), dayStart(ctx.now, zone, 2).toISOString(), zone]),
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
      lang: localeOf(row),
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
    const briefing = bucketFor(row);
    const title = `${clockLabel(row.starts_at, zone, briefing.lang)} ${plainLine(String(row.title ?? ""))}`;
    briefing.facts.push({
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
      const claim = await one(q, CLAIM, [`briefing:${userId}:${day}`, nowIso]);
      if (!claim) {continue;}
      const facts = await verifyBriefingSources(q, briefing.facts);
      if (facts.length === 0) {continue;}
      const deadlineFacts = facts.filter((fact) => fact.sourceKind === "posting");
      const interviewFacts = facts.filter((fact) => fact.sourceKind === "calendar_event");
      for (const fact of deadlineFacts) {
        await one(q, CLAIM, [`deadline:${userId}:${fact.sourceId}:${deadlineDay}`, nowIso]);
      }
      const lang = briefing.lang;
      const parts: Array<string> = [];
      if (deadlineFacts.length) {
        parts.push([lang === "en" ? "Due in 3 days" : "마감 3일 전", ...deadlineFacts.map((fact) => fact.line)].join("\n"));
      }
      if (interviewFacts.length) {
        const interviewsHeading = lang === "en"
          ? (interviewFacts.length === 1 ? "Interview tomorrow" : "Interviews tomorrow")
          : "내일 면접";
        parts.push([interviewsHeading, ...interviewFacts.map((fact) => fact.line)].join("\n"));
      }
      const items = facts.map((fact) => fact.title);
      const first = items[0] ?? "";
      const intro = lang === "en" ? "Here's what's on for today." : "오늘 챙길 일이에요.";
      const pushBody = lang === "en"
        ? (items.length <= 1 ? first : `${first} and ${items.length - 1} more`)
        : `${items.length}건: ${first} 외`;
      if (briefing.conversationId) {
        const jobId = await uuid5Url(`briefing:${userId}:${day}`);
        const messageId = await uuid5Url(`push:chat:${jobId}:assistant`);
        const card = briefingResultCard(facts, lang);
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
          [messageId, userId, briefing.conversationId, `${intro}\n\n${parts.join("\n\n")}`, nowIso]);
      }
      await sendNotification(scoped, {
        userId,
        type: "AI_DONE",
        title: lang === "en" ? "For today" : "오늘 챙길 일이 있어요",
        body: first,
        pushBody,
        target: { kind: "bot", id: briefing.botId },
        app: "push-bot",
        source: "bot",
      });
      sent += 1;
    }
    return sent;
  });
};

export const runBriefings = async (ctx: Ctx, zones: ReadonlyArray<string> = [SEOUL]): Promise<number> => {
  let sent = 0;
  for (const zone of zones) {
    try {
      sent += await briefZone(ctx, zone);
    } catch (error) {
      console.error(JSON.stringify({ briefingError: errorForLog(error) }));
    }
  }
  return sent;
};

export const utcDay = (moment: Date, shiftDays: number): string => {
  const day = new Date(Date.UTC(moment.getUTCFullYear(), moment.getUTCMonth(), moment.getUTCDate() + shiftDays));
  return day.toISOString().slice(0, 10);
};


// With the redis queue a send only writes a notify job, so claim and send share one transaction and a crash rolls
// both back for the next run. Otherwise a send is an Expo push a rollback cannot take back, so each claim commits first.
export const claimedSend = async <T>(ctx: Ctx, work: (scoped: Ctx) => Promise<T>): Promise<T> => {
  const transaction = ctx.deps.transaction;
  if (!queued(ctx) || !transaction) {return work(ctx);}
  return kickAfterCommit(() => transaction((q) => work({ ...ctx, deps: { ...ctx.deps, query: q } })));
};
