import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, asBool, data, fieldError, requireUuid, sha256Hex } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import { sendNotification } from "../push/notify.ts";
import type { Notice } from "../push/notify.ts";
import type { Text } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";
import { plainLine } from "./bots.ts";
import { isJsonObject, readObject, companyStays } from "./recruiting-shared.ts";
import { runEventTriggers } from "./event-wakeups.ts";
import { routineJobOutcome } from "./routine-outcomes.ts";
import { runProposedFollowups, runRoutines } from "./routine-runs.ts";
import { switchedOff } from "../switches.ts";
import { clockIn, SEOUL, zoneSql, zonesInUse } from "../zone.ts";
import { claimedSend, CLAIM, runBriefings, utcDay, DAY_MS } from "./notification-briefing.ts";
import { watchNotices, DUE_WATCH, runTaskReminders } from "./notification-watches.ts";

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
// notice and its opt-out are theirs. The three columns are what bot_state_v (0068) gives a thread,
// and only when it has a bot that is not deleted; without one they stay null.
export const THREAD = `SELECT c.bot_id, c.company_id, b.notifications_muted, b.display_name,
    CASE WHEN b.id IS NULL THEN NULL ELSE (
      SELECT left(m.text, 140) FROM messages m WHERE m.conversation_id = c.id
      ORDER BY m.created_at DESC, m.id DESC LIMIT 1) END AS last_message_preview,
    CASE WHEN b.id IS NULL THEN NULL ELSE (
      SELECT a.title FROM approvals a
      WHERE a.conversation_id = c.id AND a.status = 'PENDING' AND (a.expires_at IS NULL OR a.expires_at > now())
      ORDER BY a.created_at DESC LIMIT 1) END AS card_title,
    CASE WHEN b.id IS NULL THEN NULL ELSE (
      SELECT said.at IS NOT NULL AND (rm.read_at IS NULL OR said.at > rm.read_at)
      FROM (SELECT GREATEST(
          (SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id AND m.role = 'ASSISTANT'
           ORDER BY m.created_at DESC, m.id DESC LIMIT 1),
          (SELECT max(a.created_at) FROM approvals a WHERE a.conversation_id = c.id)) AS at) said
      LEFT JOIN bot_read_markers rm ON rm.user_id = b.user_id AND rm.bot_id = b.id) END AS unread,
    COALESCE(us.notify_ai_done, true) AS allowed
  FROM conversations c
  LEFT JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL
  LEFT JOIN user_settings us ON us.user_id = $2
  WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (c.company_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM company_members m WHERE m.company_id = c.company_id AND m.user_id = $2)))`;

// The lock keeps the account until the job row that names it is written.
const ACCOUNT = "SELECT id FROM users WHERE id = $1 FOR KEY SHARE";

type Outcome = "done" | "waiting" | "failed";

// A Bot's done title names the Bot (see botDoneTitle).
const BOT_TITLES: Record<Exclude<Outcome, "done">, Text> = {
  waiting: { ko: "승인할 작업이 있어요", en: "Something needs your approval" },
  failed: { ko: "답을 만들지 못했어요", en: "Couldn't finish the reply" },
};

const AGENT_TITLES: Record<Exclude<Outcome, "done">, Text> = {
  waiting: { ko: "에이전트가 확인을 기다려요", en: "The agent is waiting for you" },
  failed: { ko: "에이전트가 작업을 마치지 못했어요", en: "The agent couldn't finish" },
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
const botDoneTitle = (name: unknown): Text => {
  const text = String(name ?? "").trim();
  const label = !text ? "Bot" : text.endsWith("봇") || text.endsWith("Bot") ? text : `${text} Bot`;
  return { ko: `${withSubject(label)} 답했어요`, en: `${label} replied` };
};

const over200 = (title: Text): boolean =>
  typeof title === "string" ? title.length > 200 : title.ko.length > 200 || title.en.length > 200;

const alreadyRead = (value: unknown): boolean => value === false || value === "f" || value === "false";

// One statement per kind: pick due rows, skip opted-out users, and claim the dedupe key so a rerun sends nothing twice.
const claimed = (due: string): string => `WITH due AS (${due}), claimed AS (
  INSERT INTO notification_dedupes (dedupe_key, created_at) SELECT dedupe_key, $2::timestamptz FROM due ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key
) SELECT due.user_id, due.id, due.title FROM due JOIN claimed USING (dedupe_key)`;

const DUE_DEADLINES = claimed(`SELECT b.user_id, p.id, p.title, 'deadline:' || b.user_id || ':' || p.id || ':' || $1 AS dedupe_key
    FROM bookmarks b JOIN job_postings p ON p.id = b.posting_id JOIN users u ON u.id = b.user_id
    LEFT JOIN user_settings s ON s.user_id = b.user_id
    WHERE p.deadline = $1::date AND p.closed_at IS NULL AND ${companyStays("p.company_id")} AND COALESCE(s.notify_deadline, true)
      AND ${zoneSql("u")} = $3`);

const DUE_REMINDERS = claimed(`SELECT e.user_id, e.id, e.title, 'remind:' || e.id AS dedupe_key
    FROM calendar_events e LEFT JOIN user_settings s ON s.user_id = e.user_id
    WHERE e.remind_at IS NOT NULL AND e.remind_at <= $1::timestamptz AND e.remind_at > $3::timestamptz AND connection_consented(e.user_id, e.source) AND COALESCE(s.notify_deadline, true)`);

/** The user stopped this job, but its worker was already ending and still reports it. */
const stoppedByUser = async (ctx: Ctx, jobId: string): Promise<boolean> =>
  (await one(ctx.deps.query, "SELECT status FROM ai_jobs WHERE id = $1", [jobId]))?.status === "CANCELLED";

const recordAiDone = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const body = await readObject(ctx.request);
  const userId = requireUuid(String(body.userId ?? ""), "userId");
  const conversationId = requireUuid(String(body.conversationId ?? ""), "conversationId");
  const jobId = requireUuid(String(body.jobId ?? ""), "jobId");
  const outcome = outcomeOf(body.outcome);
  if (await stoppedByUser(ctx, jobId)) {return data(201, { id: null }, ctx.rid);}
  // A run that ends with a card is over too: the answer to the card is a new job.
  const suppress = await routineJobOutcome(ctx, jobId, outcome === "failed" ? "failed" : "done");
  if (suppress && (outcome === "failed" || outcome === "done")) {return data(201, { id: null }, ctx.rid);}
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
  const title: Text = botId ? (outcome === "done" ? botDoneTitle(row.display_name) : BOT_TITLES[outcome])
    : outcome !== "done" ? AGENT_TITLES[outcome]
    : ((body.title === null || body.title === undefined) || body.title === ""
      ? { ko: "AI 작업이 끝났어요", en: "AI task finished" }
      : String(body.title));
  if (over200(title)) {throw fieldError("title", "must be at most 200 characters");}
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
const recordDocDone = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const body = await readObject(ctx.request);
  const userId = requireUuid(String(body.userId ?? ""), "userId");
  const jobId = requireUuid(String(body.jobId ?? ""), "jobId");
  const notificationId = requireUuid(String(body.notificationId ?? ""), "notificationId");
  const target = body.target;
  if (!isJsonObject(target)) {throw fieldError("target", "must be an object");}
  if (await stoppedByUser(ctx, jobId)) {return data(201, { id: null }, ctx.rid);}
  const stored = await one(ctx.deps.query, "SELECT title, body FROM notifications WHERE id = $1 AND user_id = $2", [notificationId, userId]);
  const title = stored ? String(stored.title ?? "") : String(body.title ?? "").trim();
  const text = stored ? String(stored.body ?? "") : String(body.body ?? "");
  if (!stored) {
    if (!title || title.length > 200) {throw fieldError("title", "must be 1 to 200 characters");}
    if (text.length > 1000) {throw fieldError("body", "must be at most 1000 characters");}
  }
  const id = await claimedSend(ctx, async (scoped) => {
    if (!(await one(scoped.deps.query, ACCOUNT, [userId]))) {return null;}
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

const claimAndSend = async (ctx: Ctx, claim: (q: Query) => Promise<Array<Notice>>): Promise<number> => claimedSend(ctx, async (scoped) => {
  const notices = await claim(scoped.deps.query);
  for (const notice of notices) {await sendNotification(scoped, notice);}
  return notices.length;
});

const runNotificationJobs = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  const nowIso = ctx.now.toISOString();
  // The briefing claims its postings' deadline keys first, so the deadline step below cannot push them again.
  let briefings = 0;
  let zones = [SEOUL];
  try {
    zones = await zonesInUse(ctx.deps.query);
    briefings = await runBriefings(ctx, zones);
  } catch (error) {
    console.error(JSON.stringify({ briefingError: errorForLog(error) }));
  }
  const lookback = new Date(ctx.now.getTime() - 2 * DAY_MS).toISOString();
  let deadlines = 0;
  for (const zone of zones) {
    const clock = clockIn(ctx.now, zone);
    if (zone !== SEOUL && clock.getUTCHours() < 8) {continue;}
    const deadlineDay = zone === SEOUL ? utcDay(ctx.now, 3) : utcDay(clock, 3);
    deadlines += await claimAndSend(ctx, async (q) => (await query(q, DUE_DEADLINES, [deadlineDay, nowIso, zone])).rows.map((row) => {
      const title = String(row.title ?? "");
      return { userId: String(row.user_id), type: "DEADLINE", title, body: title, target: { kind: "posting", id: String(row.id) } };
    }));
  }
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
