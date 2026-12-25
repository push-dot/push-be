import type { Deps, FrontEnv, JsonObject } from "../types.ts";
import { asBool, errorResponse, fieldError, jsonResponse, parseUuid } from "../http.ts";
import { proxy } from "./proxy.ts";
import { interpretAuth, rememberBag, revalidateAuth, requireUser, tokenContext } from "../middleware/auth.ts";
import { rateParams } from "../middleware/ratelimit.ts";
import { queryToleratingCompany, STREAM_SQL } from "../middleware/ratelimit-sql.ts";
import { SCOPED_FOUND, ACTIVE_JOB, BOT_FOUND, BOT_SEEN, present } from "./conversation-shared.ts";
import type { Row } from "./conversation-shared.ts";
import { jobEvents } from "./conversation-events.ts";
import type { Reader } from "./conversation-events.ts";

const ACTIVE_JOB_SQL = SCOPED_FOUND
  + " SELECT (SELECT id FROM found) AS conversation_id, (SELECT company_id FROM found) AS conversation_company_id, (" + ACTIVE_JOB + ") AS job_id";

// A company conversation is shared, so any member may stop its running job. In a
// personal or bot conversation only the job's creator may. `mine` is false when
// the caller may not stop the running job, and null when there is no running job.
const CANCEL_JOB = "SELECT j.id, (j.user_id = $2::uuid OR found.company_id IS NOT NULL) AS mine FROM chat_jobs j "
  + "JOIN found ON found.id = j.conversation_id "
  + "WHERE j.status IN ('PENDING', 'RUNNING') "
  + "ORDER BY j.created_at DESC LIMIT 1";

// The job-end trigger (migration 0055) writes the cancelled event inside this
// statement, so a stream always sees the terminal event. An insert here would
// be a second row. A job that finished in the meantime updates no row.
const cancelSql = (found: string, seen: string): string => found + ", active AS (" + CANCEL_JOB + "), job AS ("
  + "SELECT id FROM active WHERE mine), cancelled AS ("
  + "UPDATE chat_jobs SET status = 'CANCELLED', updated_at = now() "
  + "WHERE id = (SELECT id FROM job) AND status IN ('PENDING', 'RUNNING') RETURNING id"
  + ") SELECT " + seen + ", (SELECT id FROM cancelled) AS job_id, "
  + "(SELECT mine FROM active) AS mine, chat_run_resumable((SELECT id FROM found)) AS resumable";

export const CANCEL_SQL = cancelSql(SCOPED_FOUND, "(SELECT id FROM found) AS conversation_id");

const BOT_ACTIVE_JOB_SQL = BOT_FOUND + " SELECT " + BOT_SEEN + ", (" + ACTIVE_JOB + ") AS job_id";

const BOT_CANCEL_SQL = cancelSql(BOT_FOUND, BOT_SEEN);

type Active = { jobId: string | null; reader: Reader | null };

/** The running job of a found conversation; only a company's has a reader to check again. */
const activeOf = (row: Row, userId: string): Active => ({
  jobId: present(row.job_id) ? String(row.job_id) : null,
  reader: present(row.conversation_company_id) ? { userId } : null,
});

/** The newest running job, or a 404 when the conversation is not visible. */
async function activeJobFor(deps: Deps, userId: string, id: string, companyId: string | null, rid: string): Promise<Active | Response> {
  const rows = await deps.query(ACTIVE_JOB_SQL, [id, userId, companyId]);
  if (!present(rows[0]?.conversation_id)) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
  return activeOf(rows[0], userId);
}

type Limits = { user: number; public: number; windowMs: number };

/** The row of the job a cancel statement stopped, or the error it answers with. `seen` is the column that is null when the caller may not see the chat. */
const cancelActive = async (deps: Deps, sql: string, params: Array<unknown>, seen: string, rid: string): Promise<Row | Response> => {
  try {
    const row = (await deps.query(sql, params))[0];
    if (!present(row?.[seen])) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
    if (present(row.job_id)) {return row;}
    const mine = row.mine;
    if (mine === false || mine === "f" || mine === "false") {
      return errorResponse(403, "FORBIDDEN", "forbidden", rid);
    }
    return errorResponse(409, "CONFLICT", "no active stream", rid);
  } catch {
    return errorResponse(500, "INTERNAL", "internal error", rid);
  }
};

export const streamCancel = async (request: Request, env: FrontEnv, deps: Deps, rawId: string, rid: string, limits: { user: number; public: number; windowMs: number }, now: () => Date): Promise<Response> => {
  const id = parseUuid(rawId);
  if (!id) {return fieldError("id", "must be a UUID", rid);}
  const user = await requireUser(request, env, deps, rid, limits, now);
  if (user instanceof Response) {return user;}
  const row = await cancelActive(deps, CANCEL_SQL, [id, user.id, user.companyId], "conversation_id", rid);
  if (row instanceof Response) {return row;}
  return jsonResponse(200, { data: { jobId: String(row.job_id), status: "CANCELLED" } }, rid);
};

const botAddress = (raw: string): string | null => (raw === "push" ? raw : parseUuid(raw));

export const streamBotCancel = async (request: Request, env: FrontEnv, deps: Deps, rawId: string, rid: string, limits: Limits, now: () => Date): Promise<Response> => {
  const address = botAddress(rawId);
  if (!address) {return fieldError("id", "must be a UUID", rid);}
  const user = await requireUser(request, env, deps, rid, limits, now);
  if (user instanceof Response) {return user;}
  const row = await cancelActive(deps, BOT_CANCEL_SQL, [address, user.id], "bot_id", rid);
  if (row instanceof Response) {return row;}
  return jsonResponse(200, { data: { status: "CANCELLED", resumable: asBool(row.resumable) } }, rid);
};

const resumeSeq = (request: Request, url: URL): number => {
  const raw = url.searchParams.get("after") || request.headers.get("last-event-id") || "";
  return /^[0-9]+$/.test(raw) ? Number(raw) : 0;
};

export const streamBotActive = async (request: Request, env: FrontEnv, deps: Deps, url: URL, rawId: string, rid: string, limits: Limits, now: () => Date): Promise<Response> => {
  const address = botAddress(rawId);
  if (!address) {return fieldError("id", "must be a UUID", rid);}
  const user = await requireUser(request, env, deps, rid, limits, now);
  if (user instanceof Response) {return user;}
  let row: Row | undefined;
  try {
    row = (await deps.query(BOT_ACTIVE_JOB_SQL, [address, user.id]))[0];
  } catch {
    return errorResponse(500, "INTERNAL", "internal error", rid);
  }
  if (!present(row?.bot_id)) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
  if (!present(row?.job_id)) {return new Response(null, { status: 204, headers: { "x-request-id": rid } });}
  return jobEvents(request, String(row?.job_id), resumeSeq(request, url), env, deps, rid, true);
};

export async function streamActive(request: Request, env: FrontEnv, deps: Deps, url: URL, rawId: string, rid: string, limits: { user: number; public: number; windowMs: number }, now: () => Date): Promise<Response> {
  const id = parseUuid(rawId);
  if (!id) {return fieldError("id", "must be a UUID", rid);}
  const ctx = await tokenContext(request, env, deps, rid, limits, now);
  if (ctx instanceof Response) {return ctx;}
  let active: Active;
  try {
    if (ctx.user || ctx.revalidate) {
      const user = ctx.user ?? await revalidateAuth(ctx, env, deps, rid);
      if (user instanceof Response) {return user;}
      const found = await activeJobFor(deps, user.id, id, user.companyId, rid);
      if (found instanceof Response) {return found;}
      active = found;
    } else if (ctx.dev) {
      const user = await requireUser(request, env, deps, rid, limits, now);
      if (user instanceof Response) {return user;}
      const found = await activeJobFor(deps, user.id, id, user.companyId, rid);
      if (found instanceof Response) {return found;}
      active = found;
    } else {
      const rows = await queryToleratingCompany(deps.query, STREAM_SQL, [
        ...rateParams(ctx.hash, ctx.moment, limits.user, ctx.batch, ctx.release), id,
      ]);
      const user = interpretAuth(rows, ctx.moment, limits.user, limits.windowMs, ctx.cacheKey, true, rid, deps, rememberBag(ctx, env));
      if (user instanceof Response) {return user;}
      const conversationId = rows[0]?.conversation_id;
      if ((conversationId === null || conversationId === undefined) || conversationId === "") {
        return errorResponse(404, "NOT_FOUND", "resource not found", rid);
      }
      active = activeOf(rows[0], user.id);
    }
  } catch {
    if (ctx.user || ctx.revalidate) {return errorResponse(500, "INTERNAL", "internal error", rid);}
    try {
      const user = await requireUser(request, env, deps, rid, limits, now);
      if (user instanceof Response) {return user;}
      const found = await activeJobFor(deps, user.id, id, user.companyId, rid);
      if (found instanceof Response) {return found;}
      active = found;
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  if (!active.jobId) {return new Response(null, { status: 204, headers: { "x-request-id": rid } });}
  return jobEvents(request, active.jobId, resumeSeq(request, url), env, deps, rid, false, id, null, active.reader);
}

const queuedJobId = (body: unknown): string => {
  if (typeof body !== "object" || body === null || !("data" in body)) {return "";}
  const { data } = body;
  if (typeof data !== "object" || data === null || !("result" in data)) {return "";}
  const { result } = data;
  if (typeof result !== "object" || result === null || !("value" in result)) {return "";}
  const { value } = result;
  if (typeof value !== "object" || value === null || !("jobId" in value)) {return "";}
  return String(value.jobId ?? "");
};

const queuedUserMessage = (body: unknown): JsonObject | null => {
  if (typeof body !== "object" || body === null || !("data" in body)) {return null;}
  const { data } = body;
  if (typeof data !== "object" || data === null || !("userMessage" in data)) {return null;}
  const { userMessage } = data;
  if (typeof userMessage !== "object" || userMessage === null) {return null;}
  if (!("id" in userMessage) || !("text" in userMessage) || !("masked" in userMessage)) {return null;}
  const { id, text, masked } = userMessage;
  if (typeof id !== "string" || typeof text !== "string" || typeof masked !== "boolean") {return null;}
  return { id, text, masked };
};

/** Queues the send in core and streams its job. `bot` is true for a send addressed by bot. */
export const streamMessage = async (request: Request, env: FrontEnv, deps: Deps, rid: string, bot = false, conversationId: string | null = null): Promise<Response> => {
  const queued = await proxy(request, env.CORE, rid);
  if (queued.status !== 202) {return queued;}
  const body = await queued.json().catch(() => null) as unknown;
  const jobId = queuedJobId(body);
  if (!parseUuid(jobId)) {return errorResponse(500, "INTERNAL", "internal error", rid);}
  // A bot thread is personal. Core does not say whose another conversation is, so its stream looks that up later.
  return jobEvents(request, jobId, 0, env, deps, rid, bot, conversationId, queuedUserMessage(body), bot ? null : { userId: null });
};
