import { requireAgentConsent } from "../agent-consent.ts";
import { boundTransaction, ensureMonthlyGrant, lockOwner } from "../billing/credits.ts";
import type { Query, QueryResult } from "../db.ts";
import { one, query } from "../db.ts";
import { QUEUED_STATUS } from "../ai-jobs.ts";
import { HttpError, asBool, data, fieldError, requireUuid, uuid5Url } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { leastMicro, planTier } from "../jobs/config.ts";
import type { QueueName } from "../jobs/config.ts";
import { reserveCredits } from "../jobs/credits.ts";
import { kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { stepTimer } from "../send-steps.ts";
import { CANONICAL_ACCESS, PERSONAL_INTENTS, SAVED_ACCESS_MODE, aiDto, allowChat, effortFor, enqueueChatMessage } from "./conversation-messages.ts";
import { resolveApproval } from "./conversation-approvals.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { readObject, textOf } from "./recruiting-shared.ts";
import { langOf } from "../reply-lang.ts";
import { resolveBot } from "./bot-resolve.ts";

const MATERIAL_KINDS = ["file", "document", "posting", "link"] as const;
type MaterialKind = (typeof MATERIAL_KINDS)[number];

/** What the client sends. A message stores it with the material's title at send time. */
type AttachmentRef = { kind: MaterialKind; id: string };
type Material = AttachmentRef & { title: string; url?: string };
type Row = QueryResult["rows"][number];

/** Per kind, the rows among $1 the caller may attach, as (id, title). An owned kind takes the caller as $2. */
const MATERIALS: Record<MaterialKind, { sql: string; owned: boolean }> = {
  file: { owned: true, sql: "SELECT id, file_name AS title FROM sources WHERE id = ANY($1::uuid[]) AND user_id = $2" },
  document: { owned: true, sql: "SELECT id, title FROM documents WHERE id = ANY($1::uuid[]) AND user_id = $2 AND status <> 'ARCHIVED'" },
  posting: { owned: false, sql: "SELECT id, company || ' · ' || title AS title FROM job_postings WHERE id = ANY($1::uuid[]) AND status <> 'DRAFT'" },
  link: { owned: true, sql: "SELECT id, COALESCE(NULLIF(title, ''), url) AS title, url FROM user_links WHERE id = ANY($1::uuid[]) AND user_id = $2 AND deleted_at IS NULL" },
};

const ACCESS_MODES = ["ALWAYS_ASK", "AUTO", "BYPASS", "READ_ONLY"];
const MAX_ATTACHMENTS = 10;
const MAX_MATCHES = 200;
const FOREIGN_KEY_VIOLATION = "23503";

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

const keyOf = (ref: AttachmentRef): string => `${ref.kind}:${ref.id}`;

const attachmentRefs = (raw: unknown): Array<AttachmentRef> => {
  if (raw === null || raw === undefined) {return [];}
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) {throw fieldError("attachments", `must be a list of at most ${MAX_ATTACHMENTS}`);}
  const refs = raw.map((item: unknown): AttachmentRef => {
    const ref: { kind?: unknown; id?: unknown } = item && typeof item === "object" ? item : {};
    const kind = MATERIAL_KINDS.find((name) => name === ref.kind);
    if (!kind || Object.keys(ref).some((key) => key !== "kind" && key !== "id")) {throw fieldError("attachments", "each item is { kind, id }");}
    return { kind, id: requireUuid(String(ref.id ?? ""), "attachments") };
  });
  return [...new Map(refs.map((ref) => [keyOf(ref), ref])).values()];
};

const resolveAttachments = async (ctx: Ctx, refs: Array<AttachmentRef>): Promise<Array<Material>> => {
  const found = new Map<string, Row>();
  await Promise.all(MATERIAL_KINDS.map(async (kind) => {
    const ids = refs.flatMap((ref) => (ref.kind === kind ? [ref.id] : []));
    if (ids.length === 0) {return;}
    const { sql, owned } = MATERIALS[kind];
    const rows = await query(ctx.deps.query, sql, owned ? [ids, ctx.user.id] : [ids]);
    for (const row of rows.rows) {found.set(keyOf({ kind, id: String(row.id) }), row);}
  }));
  return refs.map((ref) => {
    const row = found.get(keyOf(ref));
    if (!row) {throw new HttpError(409, "ATTACHMENT_GONE", "an attached material is gone", { kind: ref.kind, id: ref.id });}
    const material: Material = { ...ref, title: String(row.title ?? "") };
    if (row.url !== null && row.url !== undefined) {material.url = String(row.url);}
    return material;
  });
};

/** Attachments as the job context the AI service reads. A run takes one document and one posting, so the first of each. */
const contextOf = (materials: Array<Material>) => {
  const ids = (kind: MaterialKind): Array<string> => materials.flatMap((material) => (material.kind === kind ? [material.id] : []));
  return {
    documentId: ids("document")[0] ?? null,
    versionId: null,
    evidenceIds: ids("file"),
    postingId: ids("posting")[0] ?? null,
    urls: materials.flatMap((material) => (material.url ? [material.url] : [])),
  };
};

const threadOf = async (ctx: Ctx, botId: string): Promise<string | null> => {
  const row = await one(ctx.deps.query, "SELECT id FROM conversations WHERE bot_id = $1 AND user_id = $2", [botId, ctx.user.id]);
  return row ? String(row.id) : null;
};

// The unique index on bot_id (migration 0053) makes two first sends meet on one row.
// The title is the bot's name, so the AI service never renames the thread from a placeholder.
export const ensureThread = async (ctx: Ctx, botId: string): Promise<string> => {
  const present = await threadOf(ctx, botId);
  if (present) {return present;}
  await query(ctx.deps.query,
    `INSERT INTO conversations (id, user_id, revision, title, pinned, archived, created_at, updated_at, bot_id, posting_id)
     SELECT $1, b.user_id, 1, b.display_name, false, false, $2, $2, b.id, b.posting_id FROM bots b WHERE b.id = $3 AND b.user_id = $4
     ON CONFLICT (bot_id) WHERE bot_id IS NOT NULL DO NOTHING`,
    [crypto.randomUUID(), ctx.now.toISOString(), botId, ctx.user.id]);
  const thread = await threadOf(ctx, botId);
  if (!thread) {throw notFound();}
  return thread;
};

const accessModeOf = async (ctx: Ctx, raw: unknown): Promise<string> => {
  if (raw !== null && raw !== undefined) {
    if (typeof raw !== "string" || !ACCESS_MODES.includes(raw)) {throw fieldError("accessMode", `must be one of ${ACCESS_MODES.join(", ")}`);}
    return raw;
  }
  const saved = await one(ctx.deps.query, SAVED_ACCESS_MODE, [ctx.user.id]);
  return CANONICAL_ACCESS[String(saved?.ai_access_mode ?? "")] ?? "AUTO";
};

type BotSend = { text: string; materials: Array<Material>; intent: string | null; ai: JsonObject | null; accessMode: string };

/** One message into the bot's thread, as the app sends it. The caller checked consent. */
const sendToBot = async (ctx: Ctx, botId: string, { text, materials, intent, ai, accessMode }: BotSend, steps = stepTimer()): Promise<Response> => {
  await allowChat(ctx, ai);
  if (ai) {ai.effort = effortFor("PERSONAL", ctx.user.plan);}
  const payload = {
    text, context: contextOf(materials), ai, accessMode, access_mode: accessMode, intent, applicationId: null,
    lang: langOf(ctx.request.headers.get("accept-language"), ctx.user.locale),
  };
  try {
    const thread = await steps.time("thread", ensureThread(ctx, botId));
    return await enqueueChatMessage(ctx, thread, payload, text, materials.map(({ kind, id, title }) => ({ kind, id, title })), false, steps);
  } catch (error) {
    // The bot was deleted while this send was under way. Its thread took every row of the send with it.
    if (typeof error === "object" && error !== null && "code" in error && error.code === FOREIGN_KEY_VIOLATION) {throw notFound();}
    throw error;
  }
};

/**
 * Checks that run together. All of them finish, so none is left running behind the answer, and then the first
 * failure in the order given is thrown: the error the person got when they ran one by one.
 */
const inOrder = async <T extends Array<Promise<unknown>>>(...checks: T) => {
  const failed = (await Promise.allSettled(checks)).find((check) => check.status === "rejected");
  if (failed) {throw failed.reason;}
  return Promise.all(checks);
};

const botMessageOf = async (ctx: Ctx) => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["text", "attachments", "intent", "accessMode", "ai"]);
  const text = textOf(body.text, "text", 1, 20_000);
  const refs = attachmentRefs(body.attachments);
  if (body.intent !== null && body.intent !== undefined && (typeof body.intent !== "string" || !PERSONAL_INTENTS.has(body.intent))) {
    throw fieldError("intent", "unsupported intent");
  }
  return { text, refs, intent: typeof body.intent === "string" ? body.intent : null, ai: aiDto(body.ai), accessMode: body.accessMode };
};

const postBotMessage = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const steps = stepTimer();
  const message = botMessageOf(ctx);
  const [bot, , { text, refs, intent, ai }, accessMode] = await inOrder(
    steps.time("bot", resolveBot(ctx, idRaw)),
    steps.time("consent", requireAgentConsent(ctx)),
    message,
    message.then((sent) => accessModeOf(ctx, sent.accessMode)),
  );
  const materials = await resolveAttachments(ctx, refs);
  return sendToBot(ctx, String(bot.id), { text, materials, intent, ai, accessMode }, steps);
};

const hasDataRow = (value: unknown): value is { data: Row } =>
  typeof value === "object" && value !== null && "data" in value && typeof value.data === "object" && value.data !== null;

const answerBotCard = async (ctx: Ctx, idRaw: string, approvalRaw: string): Promise<Response> => {
  const bot = await resolveBot(ctx, idRaw);
  await requireAgentConsent(ctx);
  const thread = await threadOf(ctx, String(bot.id));
  if (!thread) {throw notFound();}
  const answer = await resolveApproval(ctx, thread, approvalRaw);
  const answered: unknown = await answer.json();
  if (!hasDataRow(answered)) {throw new TypeError("approval answer has no data");}
  const { jobId: _job, ...card } = answered.data;
  return data(answer.status, card, ctx.rid);
};

// A message's id is a hash of its job's id and cannot be read back, so each job's two ids are computed until every match has its turn.
// shortcut: walks the thread's jobs newest first, store the job id on the message when a thread reaches tens of thousands of turns.
const turnsOf = async (ctx: Ctx, thread: string, messages: Array<Row>): Promise<Map<string, string>> => {
  const wanted = new Set(messages.map((message) => String(message.id)));
  const turns = new Map<string, string>();
  if (wanted.size === 0) {return turns;}
  const jobs = await query(ctx.deps.query,
    "SELECT id FROM ai_jobs WHERE conversation_id = $1 AND type = 'chat' AND created_at <= $2 ORDER BY created_at DESC",
    [thread, messages[0].created_at]);
  for (const job of jobs.rows) {
    if (turns.size === wanted.size) {break;}
    for (const role of ["user", "assistant"]) {
      const messageId = await uuid5Url(`push:chat:${job.id}:${role}`);
      if (wanted.has(messageId)) {turns.set(messageId, String(job.id));}
    }
  }
  return turns;
};

const findInChat = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const bot = await resolveBot(ctx, idRaw);
  const q = textOf(ctx.url.searchParams.get("q") ?? "", "q", 1, 200);
  const thread = await threadOf(ctx, String(bot.id));
  if (!thread) {return data(200, { total: 0, items: [] }, ctx.rid);}
  const matches = await query(ctx.deps.query,
    `SELECT m.id, m.created_at, count(*) OVER () AS total FROM messages m
     WHERE m.conversation_id = $1 AND strpos(lower(m.text), lower($2)) > 0
     ORDER BY m.created_at DESC, m.id DESC LIMIT ${MAX_MATCHES}`,
    [thread, q]);
  const turns = await turnsOf(ctx, thread, matches.rows);
  const items = matches.rows.flatMap((message) => {
    const turnId = turns.get(String(message.id));
    return turnId ? [{ messageId: String(message.id), turnId, at: ts(message.created_at) }] : [];
  });
  // A message whose job is gone has no turn to open, so it is not a match.
  const total = Number(matches.rows[0]?.total ?? 0) - (matches.rows.length - items.length);
  return data(200, { total, items }, ctx.rid);
};

const CARD_EVENT_KINDS = ["approval", "choice", "plan", "paper", "todo", "diff", "fit", "result"];

const TURN_JOB = `SELECT j.id, j.user_id, j.company_id, j.plan, j.queue, j.status, j.conversation_id, j.payload, j.created_at
  FROM ai_jobs j JOIN conversations c ON c.id = j.conversation_id
  WHERE j.id = $1 AND j.type IN ('chat', 'employer_ai') AND c.bot_id = $2 AND c.user_id = $3`;

const NEWER_TURN = `SELECT 1 FROM ai_jobs
  WHERE conversation_id = $1 AND type IN ('chat', 'employer_ai') AND (created_at, id) > ($2::timestamptz, $3::uuid) LIMIT 1`;

const ANSWERED = `SELECT (
    (j.status = 'DONE' AND EXISTS (
      SELECT 1 FROM messages m WHERE m.id = $2 AND btrim(m.text) <> ''))
    OR EXISTS (SELECT 1 FROM chat_events e
      WHERE e.job_id = j.id AND (e.type = ANY($3::text[]) OR e.type = 'file'))
    OR EXISTS (SELECT 1 FROM approvals a WHERE a.job_id = j.id)
    OR EXISTS (SELECT 1 FROM code.code_sessions s WHERE s.idempotency_key = 'bot-turn:' || j.id::text)
  ) AS answered FROM ai_jobs j WHERE j.id = $1`;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const payloadOf = (raw: unknown): JsonObject => {
  if (isObject(raw)) {return raw;}
  if (typeof raw !== "string") {return {};}
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const readEmptyBody = async (request: Request): Promise<void> => {
  const raw = await request.text();
  if (!raw.trim()) {return;}
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isObject(body)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  forbidExtra(body, []);
};

const findTurnJob = (ctx: Ctx, botId: string, turnId: string, q: Query = ctx.deps.query, lock = false): Promise<Row | null> =>
  one(q, TURN_JOB + (lock ? " FOR UPDATE OF j" : ""), [turnId, botId, ctx.user.id]);

const QUEUE_NAMES: ReadonlyArray<QueueName> = ["q:chat:priority", "q:chat", "q:agent:priority", "q:agent", "q:document", "q:ingest", "q:notify", "q:dead"];

const queueNameOf = (value: unknown): QueueName => {
  const name = QUEUE_NAMES.find((candidate) => candidate === value);
  if (name === undefined) {throw new Error(`unknown queue ${String(value)}`);}
  return name;
};

const retryTurn = async (ctx: Ctx, idRaw: string, turnRaw: string): Promise<Response> => {
  const bot = await resolveBot(ctx, idRaw);
  await requireAgentConsent(ctx);
  await readEmptyBody(ctx.request);
  const turnId = requireUuid(turnRaw, "turnId");
  const botId = String(bot.id);
  const existing = await findTurnJob(ctx, botId, turnId);
  if (!existing) {throw notFound();}
  const stored = payloadOf(existing.payload);
  // A retry is a tap in an app: its lines follow that app, which need not be the one that sent.
  const lang = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  await allowChat(ctx, isObject(stored.ai) ? stored.ai : null);
  const transaction = ctx.deps.transaction;
  if (!transaction) {throw new HttpError(500, "INTERNAL", "internal error");}
  const outcome = await transaction(async (tx) => {
    await boundTransaction(tx, "3s");
    const companyId = existing.company_id === null || existing.company_id === undefined
      ? undefined : String(existing.company_id);
    const audience = companyId ? "EMPLOYER" : "PERSONAL";
    await lockOwner(tx, audience, companyId ?? String(existing.user_id));
    const job = await findTurnJob(ctx, botId, turnId, tx, true);
    if (!job) {throw notFound();}
    const status = String(job.status);
    if (status === "QUEUED" || status === "RETRY" || status === "RUNNING") {
      return { kind: "active" as const, status: status === "RUNNING" ? "RUNNING" : "PENDING" };
    }
    const newer = await one(tx, NEWER_TURN, [String(job.conversation_id), job.created_at, job.id]);
    if (newer) {throw new HttpError(409, "TURN_NOT_LATEST", "a newer turn exists");}
    if (status === "CANCELLED") {throw new HttpError(409, "TURN_CANCELLED", "turn was cancelled");}
    const assistantId = await uuid5Url(`push:chat:${turnId}:assistant`);
    const answered = await one(tx, ANSWERED, [turnId, assistantId, CARD_EVENT_KINDS]);
    if (asBool(answered?.answered)) {throw new HttpError(409, "TURN_ANSWERED", "turn already answered");}
    const reservation = await one(tx,
      "SELECT amount_micro, status FROM credit_reservations WHERE job_id = $1 FOR UPDATE", [turnId]);
    if (reservation && String(reservation.status) !== "RESERVED") {
      await ensureMonthlyGrant(tx, {
        audience,
        plan: job.plan === null || job.plan === undefined ? null : String(job.plan),
        ownerId: companyId ?? String(job.user_id),
        now: ctx.now,
      });
      const amount = BigInt(String(reservation.amount_micro ?? "0"));
      const onFree = !companyId && planTier(job.plan) === "FREE";
      const held = await reserveCredits(tx, {
        userId: String(job.user_id),
        companyId,
        amount,
        least: onFree ? leastMicro("chat", "FREE") : amount,
        now: ctx.now,
      });
      await query(tx,
        "UPDATE credit_reservations SET status = 'RESERVED', settled_micro = NULL, amount_micro = $3, updated_at = $2 WHERE job_id = $1",
        [turnId, ctx.now.toISOString(), held.toString()]);
    }
    const operationId = await uuid5Url(`push:chat:${turnId}:op`);
    const now = ctx.now.toISOString();
    await query(tx, "DELETE FROM chat_events WHERE job_id = $1 AND type IN ('done', 'error', 'token')", [turnId]);
    await query(tx, "DELETE FROM messages WHERE id = $1", [assistantId]);
    await query(tx, "UPDATE ai_usage SET operation_id = NULL WHERE operation_id = $1", [operationId]);
    await query(tx, "DELETE FROM operations WHERE id = $1", [operationId]);
    await query(tx,
      "UPDATE ai_jobs SET status = 'QUEUED', attempts = 0, error = NULL, heartbeat_at = NULL, run_after = $2, updated_at = $2, payload = payload || jsonb_build_object('lang', $3::text) WHERE id = $1",
      [turnId, now, lang]);
    await query(tx,
      `INSERT INTO chat_events (job_id, type, payload) SELECT j.id, 'status', ${QUEUED_STATUS("$2")} FROM ai_jobs j WHERE j.id = $1`,
      [turnId, lang]);
    await query(tx, "INSERT INTO outbox (job_id, queue) VALUES ($1, $2)", [turnId, String(job.queue)]);
    return { kind: "retried" as const, queue: queueNameOf(job.queue) };
  });
  if (outcome.kind === "active") {
    return data(200, { turnId, status: outcome.status }, ctx.rid);
  }
  const kick = withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher(outcome.queue), ctx.traceId ?? ctx.rid);
  if (ctx.deps.waitUntil) {ctx.deps.waitUntil(kick);}
  else {await kick;}
  return data(202, { turnId, status: "PENDING" }, ctx.rid);
};

export const dispatchBotChat = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  const send = path.match(/^\/api\/v1\/bots\/([^/]+)\/messages\/stream$/);
  if (method === "POST" && send) {return postBotMessage(ctx, send[1]);}
  const retry = path.match(/^\/api\/v1\/bots\/([^/]+)\/turns\/([^/]+)\/retry$/);
  if (method === "POST" && retry) {return retryTurn(ctx, retry[1], retry[2]);}
  const card = path.match(/^\/api\/v1\/bots\/([^/]+)\/approvals\/([^/]+)$/);
  if (method === "POST" && card) {return answerBotCard(ctx, card[1], card[2]);}
  const matches = path.match(/^\/api\/v1\/bots\/([^/]+)\/transcript\/matches$/);
  if (method === "GET" && matches) {return findInChat(ctx, matches[1]);}
  return null;
};
