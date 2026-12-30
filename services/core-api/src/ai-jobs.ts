import { one } from "./db.ts";
import type { DbValue } from "./db.ts";
import { HttpError } from "./http.ts";
import { planTier } from "./jobs/config.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "./jobs/enqueue.ts";
import { scheduleChatJob } from "./conversations/schedule-chat-job.ts";
import type { Json, JsonObject } from "./json.ts";
import { langOf, waitingText } from "./reply-lang.ts";
import type { Lang } from "./reply-lang.ts";
import type { Ctx } from "./types.ts";

export type ResumeJob = {
  conversationId: string;
  userId: string;
  payload: JsonObject;
  idempotencyKey?: string;
};

const CARRIED = ["ai", "access_mode", "accessMode", "intent", "origin", "lang"] as const;

const CONVERSATION = `SELECT c.company_id, co.plan AS company_plan, u.plan AS user_plan, u.locale AS user_locale,
    (SELECT payload FROM ai_jobs WHERE conversation_id = c.id AND type IN ('chat', 'employer_ai') ORDER BY created_at DESC LIMIT 1) AS last
  FROM conversations c LEFT JOIN companies co ON co.id = c.company_id LEFT JOIN users u ON u.id = $2
  WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR (c.company_id IS NOT NULL
    AND c.company_id = (SELECT company_id FROM company_members WHERE user_id = $2)))`;

const LEGACY_INSERT = `WITH job AS (
    INSERT INTO chat_jobs (id, user_id, conversation_id, payload) VALUES ($1, $2, $3, $4::jsonb) RETURNING id
  ) INSERT INTO chat_events (job_id, type, payload) SELECT id, 'status', $5::jsonb FROM job RETURNING job_id`;

// The same number as bot_state_v.job_ahead (0068) for this job, counted once. 0 when the conversation has no
// bot that is not deleted, when that bot is not this user's, when j is not a queued chat, or when a newer
// active chat in the conversation is the one the list shows.
const AHEAD = `CASE
    WHEN j.type <> 'chat' OR j.status NOT IN ('QUEUED', 'RETRY') THEN 0
    WHEN NOT EXISTS (
      SELECT 1 FROM conversations c
      JOIN bots b ON b.id = c.bot_id AND b.deleted_at IS NULL AND b.user_id = j.user_id
      WHERE c.id = j.conversation_id) THEN 0
    WHEN EXISTS (
      SELECT 1 FROM ai_jobs newer
      WHERE newer.conversation_id = j.conversation_id AND newer.type = 'chat'
        AND newer.status IN ('QUEUED', 'RETRY', 'RUNNING') AND newer.created_at > j.created_at) THEN 0
    ELSE (
      SELECT count(*)::int FROM ai_jobs older
      WHERE older.user_id = j.user_id AND older.type = 'chat'
        AND older.status IN ('QUEUED', 'RETRY', 'RUNNING') AND older.created_at < j.created_at)
  END`;

/**
 * The payload of the one status row a queued chat job `j` starts with: the first phase of its run.
 * `since` is the job's creation, so a timer counts the whole run. `ahead` is the job's queue position
 * as the bot list defines it (bot_state_v.job_ahead, 0068), counted here without that view, so the stream
 * and the bot list say the same number. Outside a bot thread, and once the job runs, it is 0. The text names
 * that number only when the job waits in line: `inLine` is true for a send over the queue depth limit, else
 * a job held until a later time.
 */
export const QUEUED_STATUS = (langParam: string, inLine = "j.run_after > now()") => `(SELECT jsonb_build_object(
    'text', CASE WHEN ${inLine} AND q.ahead > 0
      THEN CASE WHEN ${langParam} = 'en' THEN q.ahead || ' ahead of you'
        ELSE '앞에 ' || q.ahead || '개 대기' END
      ELSE CASE WHEN ${langParam} = 'en' THEN 'Waiting' ELSE '대기 중' END END,
    'phase', 'queued',
    'since', to_char(j.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'ahead', q.ahead)
  FROM (SELECT ${AHEAD} AS ahead) q)`;

const STATUS = `INSERT INTO chat_events (job_id, type, payload) SELECT j.id, 'status', ${QUEUED_STATUS("$2")} FROM ai_jobs j WHERE j.id = $1`;

const WAITING = (lang: Lang) => JSON.stringify({ text: waitingText(lang) });

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const carried = (raw: DbValue): JsonObject => {
  const last: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!isJsonObject(last)) {return {};}
  const entries: Array<[string, Json]> = [];
  for (const key of CARRIED) {
    const value = last[key];
    if (value !== null && value !== undefined) {entries.push([key, value]);}
  }
  return Object.fromEntries(entries);
};

/** What a resume job would carry from the thread's last send, for the checks a send gets before it is queued. */
export const carriedSend = async (ctx: Ctx, conversationId: string, userId: string): Promise<JsonObject> =>
  carried((await one(ctx.deps.query, CONVERSATION, [conversationId, userId]))?.last ?? null);

/** A caller that queues inside its own transaction passes `afterCommit`: the worker cannot claim a row it cannot see yet. */
export const enqueueResumeJob = async (ctx: Ctx, job: ResumeJob, afterCommit?: Array<() => Promise<void>>): Promise<string> => {
  const conversation = await one(ctx.deps.query, CONVERSATION, [job.conversationId, job.userId]);
  if (!conversation) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const payload: JsonObject = { ...carried(conversation.last), text: "", ...job.payload };
  // The app's own lines follow the app. A tap says which app it is; a turn the server starts by itself, or a
  // tap that says nothing, takes the language of the last send, else of the account.
  const account = typeof conversation.user_locale === "string" ? conversation.user_locale : null;
  const asked = payload.system_note ? null : ctx.request.headers.get("accept-language");
  const lang: Lang = !asked && (payload.lang === "en" || payload.lang === "ko") ? payload.lang : langOf(asked, account);
  payload.lang = lang;
  const companyId = (conversation.company_id === null || conversation.company_id === undefined) ? undefined : String(conversation.company_id);
  if ((ctx.env.QUEUE_BACKEND || "").trim().toLowerCase() !== "redis") {
    const jobId = crypto.randomUUID();
    await one(ctx.deps.query, LEGACY_INSERT, [jobId, job.userId, job.conversationId, JSON.stringify(payload), WAITING(lang)]);
    const wake = () => scheduleChatJob(ctx, jobId, companyId);
    if (afterCommit) {afterCommit.push(wake);} else {await wake();}
    return jobId;
  }
  const { jobId, queue } = await enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type: companyId ? "employer_ai" : "chat",
    userId: job.userId,
    companyId,
    plan: planTier(companyId ? conversation.company_plan : conversation.user_plan),
    payload,
    idempotencyKey: job.idempotencyKey,
    conversationId: job.conversationId,
  }, ctx.deps.transaction);
  await one(ctx.deps.query, STATUS, [jobId, lang]);
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher(queue), ctx.traceId ?? ctx.rid);
  return jobId;
};
