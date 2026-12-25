import { requireAgentConsent } from "../agent-consent.ts";
import { one } from "../db.ts";
import type { DbValue } from "../db.ts";
import { HttpError, data, requireUuid } from "../http.ts";
import { checkBackpressure } from "../jobs/backpressure.ts";
import { planTier, queueFor } from '../jobs/config.ts';
import type { JobType } from '../jobs/config.ts';
import { enqueueJob, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import type { Json, JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { rejectArchived } from "./documents.ts";
import { isJsonObject } from "./recruiting-shared.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const readObject = async (request: Request): Promise<JsonObject> => {
  const raw = await request.text();
  if (!raw) {return {};}
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isJsonObject(body)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  return body;
};

const progressOf = (payload: DbValue): Json =>
  payload && typeof payload === "object" && !Array.isArray(payload) && !(payload instanceof Date) && !(payload instanceof Uint8Array)
    ? payload.progress ?? null
    : null;

export const jobOutcome = (status: string, result: unknown): "succeeded" | "interrupted" | "cancelled" | "failed" | null => {
  if (status === "DONE") {
    return isJsonObject(result) && result.awaiting ? "interrupted" : "succeeded";
  }
  if (status === "FAILED" || status === "DEAD") {return "failed";}
  if (status === "CANCELLED") {return "cancelled";}
  return null;
};

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

const acceptJob = async (ctx: Ctx, type: JobType, payload: JsonObject): Promise<Response> => {
  const plan = planTier(ctx.user.plan);
  const queue = queueFor(type, plan, "PERSONAL");
  const pressure = await checkBackpressure(ctx.deps.query, queue, plan, { userId: ctx.user.id });
  // O-76: over the depth gate a job is not rejected and not held back either: it stands on the stream in its
  // order and the answer says how many of the caller's jobs are ahead.
  const delayed = pressure.ok ? null : pressure;
  const key = (ctx.request.headers.get("idempotency-key") || "").trim();
  const { jobId } = await enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type,
    userId: ctx.user.id,
    plan,
    payload,
    idempotencyKey: key ? type + ":" + key : undefined,
  }, ctx.deps.transaction);
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher(queue), ctx.traceId ?? ctx.rid);
  const body = { jobId };
  if (delayed) {
    Object.assign(body, {
      status: "QUEUED",
      ahead: delayed.ahead,
      retryAfterSec: delayed.retryAfterSec,
    });
  }
  return data(202, body, ctx.rid);
};

export const getQueueJob = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const row = await one(
    ctx.deps.query,
    "SELECT id, type, status, result, error, payload, created_at, updated_at FROM ai_jobs WHERE id = $1 AND ((company_id IS NULL AND user_id = $2) OR (company_id IS NOT NULL AND company_id = (SELECT company_id FROM company_members WHERE user_id = $2)))",
    [id, ctx.user.id],
  );
  if (!row) {throw notFound();}
  const outcome = jobOutcome(String(row.status), row.result);
  return data(200, {
    id: String(row.id),
    type: String(row.type),
    status: String(row.status),
    outcome,
    endedAt: outcome === null ? null : ts(row.updated_at),
    progress: progressOf(row.payload),
    result: row.result ?? null,
    error: row.error ?? null,
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  }, ctx.rid);
};

export const enqueueFit = async (ctx: Ctx, postingIdRaw: string): Promise<Response> => {
  const postingId = requireUuid(postingIdRaw, "id");
  const body = await readObject(ctx.request);
  const documentId = requireUuid(String(body.documentId ?? ""), "documentId");
  const owned = await one(
    ctx.deps.query,
    "SELECT d.id, d.status FROM documents d JOIN job_postings p ON p.id = $2 WHERE d.id = $1 AND d.user_id = $3",
    [documentId, postingId, ctx.user.id],
  );
  if (!owned) {throw notFound();}
  rejectArchived(owned);
  await requireAgentConsent(ctx);
  return acceptJob(ctx, "fit", { postingId, documentId });
};

export const enqueueDocumentGenerate = async (ctx: Ctx, documentIdRaw: string): Promise<Response> => {
  const documentId = requireUuid(documentIdRaw, "id");
  const body = await readObject(ctx.request);
  if (!Number.isInteger(body.expectedRevision)) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be an integer", { field: "expectedRevision" });
  }
  const evidence = body.evidenceIds ?? [];
  if (!Array.isArray(evidence) || evidence.some((v) => typeof v !== "string" || !UUID_RE.test(v))) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be a list of UUIDs", { field: "evidenceIds" });
  }
  const owned = await one(ctx.deps.query, "SELECT id, status FROM documents WHERE id = $1 AND user_id = $2", [documentId, ctx.user.id]);
  if (!owned) {throw notFound();}
  rejectArchived(owned);
  return acceptJob(ctx, "document", { documentId, kind: "generate", body });
};
