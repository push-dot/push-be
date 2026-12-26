import { AsyncLocalStorage } from "node:async_hooks";

import type { DbValue, Query, Transaction } from "../db.ts";
import { isLockTimeout, isUnique, one } from "../db.ts";
import { HttpError } from "../http.ts";
import { reserveCredits } from "./credits.ts";
import { estimateMicro, leastMicro, maxAttempts, queueFor } from './config.ts';
import type { Audience, JobType, Plan, QueueName } from './config.ts';

import { boundTransaction, ensureMonthlyGrant, lockOwner } from "../billing/credits.ts";

export { availableMicro } from "./credits.ts";

export type EnqueueInput = {
  type: JobType;
  userId: string;
  companyId?: string;
  plan: Plan;
  payload: unknown;
  idempotencyKey?: string;
  conversationId?: string;
  now?: Date;
  /** Queue congestion (O-76): the dispatcher holds the job in q:delayed until this time. */
  runAfter?: Date;
  /** Refuse the job, in the same transaction that writes it, once the user has asked to delete the account. */
  liveOwner?: boolean;
  /** The request-key row and the provider block, when the caller has just read them with `enqueueReads`. */
  reads?: EnqueueReads;
  /** Written also while a provider block is open: the worker keeps it queued until it can run. */
  whileBlocked?: true;
};

// A deletion request in flight either commits first and this finds no row, or waits until the job exists. Not FOR SHARE:
// the hold locks the same row next, and two sends would deadlock on raising a shared lock.
const LIVE_OWNER = "SELECT id FROM users WHERE id = $1 AND deletion_requested_at IS NULL FOR NO KEY UPDATE";

// Under the company row lock a removal has committed, or cancels the job written here once it commits.
const STILL_MEMBER = "SELECT 1 AS member FROM company_members WHERE company_id = $1 AND user_id = $2";

const EXISTING = "SELECT id, queue FROM ai_jobs WHERE user_id = $1 AND idempotency_key = $2";

// 2-8: the worker writes provider_blocks when the provider circuit opens and clears it on a probe.
const PROVIDER_BLOCK = "SELECT cause FROM provider_blocks ORDER BY opened_at LIMIT 1";
const PROVIDER_JOB_TYPES = new Set(["chat", "employer_ai", "document", "fit", "ingest"]);

const isGoneChat = (error: unknown): boolean => String(error).includes("ai_jobs_conversation_id_fkey");

const existingOf = async (db: Query, userId: string, key: string | undefined) => (key ? one(db, EXISTING, [userId, key]) : undefined);

const blockOf = async (db: Query, type: JobType) => (PROVIDER_JOB_TYPES.has(type) ? one(db, PROVIDER_BLOCK) : undefined);

/** The two reads `enqueueJob` starts with, run together. Neither writes. */
export const enqueueReads = async (db: Query, userId: string, key: string | undefined, type: JobType) => {
  const [existing, block] = await Promise.all([existingOf(db, userId, key), blockOf(db, type)]);
  return { existing, block };
};

type EnqueueReads = Awaited<ReturnType<typeof enqueueReads>>;

const INSERT_WITH_RESERVE = `WITH ins_job AS (
  INSERT INTO ai_jobs (
    id, type, queue, user_id, company_id, plan, status, attempts, max_attempts,
    payload, idempotency_key, conversation_id
  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10)
  RETURNING id, queue
), ins_res AS (
  INSERT INTO credit_reservations (job_id, user_id, company_id, amount_micro, status)
  SELECT id, $4, $5, $11::bigint, 'RESERVED' FROM ins_job
  RETURNING job_id
), ins_out AS (
  INSERT INTO outbox (job_id, queue)
  SELECT id, queue FROM ins_job
  RETURNING job_id
)
SELECT ins_job.id, ins_job.queue FROM ins_job
JOIN ins_res ON ins_res.job_id = ins_job.id
JOIN ins_out ON ins_out.job_id = ins_job.id`;

const INSERT_OPEN = `WITH ins_job AS (
  INSERT INTO ai_jobs (
    id, type, queue, user_id, company_id, plan, status, attempts, max_attempts,
    payload, idempotency_key, conversation_id
  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10)
  RETURNING id, queue
), ins_out AS (
  INSERT INTO outbox (job_id, queue)
  SELECT id, queue FROM ins_job
  RETURNING job_id
)
SELECT ins_job.id, ins_job.queue FROM ins_job
JOIN ins_out ON ins_out.job_id = ins_job.id`;

// O-76: only a delayed job changes the INSERT text, so the normal path keeps
// the exact statements the parity recordings and SQL checks were made with.
const INSERT_WITH_RESERVE_DELAYED = INSERT_WITH_RESERVE.replace(
  "payload, idempotency_key, conversation_id\n  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10)",
  "payload, idempotency_key, conversation_id, run_after\n"
    + "  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10, $12::timestamptz)",
);

const INSERT_OPEN_DELAYED = INSERT_OPEN.replace(
  "payload, idempotency_key, conversation_id\n  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10)",
  "payload, idempotency_key, conversation_id, run_after\n"
    + "  ) VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 0, $7, $8::jsonb, $9, $10, $11::timestamptz)",
);

type KickEnv = { origin: string; secret: string; fetchImpl: typeof fetch; traceId: string };

const kickStore = new AsyncLocalStorage<KickEnv>();

const trimOrigin = (value: string | undefined): string => (value || "").trim().replace(/\/+$/, "");

export const withDispatcher = async <T>(
  env: { DISPATCH_ORIGIN?: string; DISPATCH_SECRET?: string },
  fetchImpl: typeof fetch,
  run: () => Promise<T>,
  traceId = "",
): Promise<T> => kickStore.run({
  origin: trimOrigin(env.DISPATCH_ORIGIN || process.env.DISPATCH_ORIGIN),
  secret: env.DISPATCH_SECRET || process.env.DISPATCH_SECRET || "",
  fetchImpl,
  traceId,
}, run);

const KICK_TIMEOUT_MS = 5000;

const deferredKicks = new AsyncLocalStorage<Map<QueueName, KickEnv | undefined>>();

export const kickAfterCommit = async <T>(run: () => Promise<T>): Promise<T> => {
  const pending = new Map<QueueName, KickEnv | undefined>();
  const result = await deferredKicks.run(pending, run);
  for (const [queue, bound] of pending) {
    await (bound ? kickStore.run(bound, () => kickDispatcher(queue)) : kickDispatcher(queue));
  }
  return result;
};

/** One POST to the dispatcher, false when it did not take it. */
const postDispatcher = async (bound: KickEnv | undefined, origin: string, path: string, body: unknown): Promise<boolean> => {
  const fetchImpl = bound?.fetchImpl || fetch;
  const headers = new Headers({
    "content-type": "application/json",
    "x-push-dispatch-secret": bound?.secret || process.env.DISPATCH_SECRET || "",
  });
  if (bound?.traceId) {headers.set("x-trace-id", bound.traceId);}
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), KICK_TIMEOUT_MS);
  try {
    const res = await fetchImpl(origin + path, { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
};

/** A committed follow-up, so the dispatcher asks core to run it at its time. One lost here waits for the hourly run. */
export const tellFollowup = async (id: string, at: string): Promise<void> => {
  const bound = kickStore.getStore();
  const origin = bound?.origin || trimOrigin(process.env.DISPATCH_ORIGIN);
  if (origin && !(await postDispatcher(bound, origin, "/internal/followup", { id, at }))) {
    console.error("dispatcher follow-up notice failed");
  }
};

export const kickDispatcher = async (queue: QueueName): Promise<void> => {
  const bound = kickStore.getStore();
  const deferred = deferredKicks.getStore();
  if (deferred) {
    deferred.set(queue, bound);
    return;
  }
  const origin = bound?.origin || trimOrigin(process.env.DISPATCH_ORIGIN);
  if (!origin) {return;}
  const kick = (): Promise<boolean> => postDispatcher(bound, origin, "/internal/kick", { queue });
  // One retry; a kick lost after that waits for the dispatcher's idle outbox poll.
  if (!(await kick()) && !(await kick())) {console.error("dispatcher kick failed");}
};

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

/** `existed`: an earlier send with this request key made the job. */
interface Queued { jobId: string; queue: QueueName; existed?: true }

const QUEUE_NAMES: ReadonlyArray<QueueName> = ["q:chat:priority", "q:chat", "q:agent:priority", "q:agent", "q:document", "q:ingest", "q:notify", "q:dead"];

// ai_jobs.queue only ever holds a name queueFor returned; anything else is a corrupt row.
const queueNameOf = (value: DbValue | undefined): QueueName => {
  const name = QUEUE_NAMES.find((candidate) => candidate === value);
  if (name === undefined) {throw new Error(`unknown queue ${String(value)}`);}
  return name;
};

const queued = (row: Row): Queued => ({
  jobId: String(row.id),
  queue: queueNameOf(row.queue),
});

export const billingBusy = (): HttpError => new HttpError(429, "QUEUE_BUSY", "billing is busy", { retryAfterSec: 5, ahead: 0, reason: "BILLING_LOCKED" });

// A charged job grants the month, reads the balance and reserves in one transaction that first locks the owner row, the lock
// billing writes (store and Stripe refunds) take: a refund cannot land between the read and the reservation. Free jobs skip it.
export const enqueueJob = async (db: Query, input: EnqueueInput, transaction?: Transaction): Promise<Queued> => {
  const existing = input.reads ? input.reads.existing : await existingOf(db, input.userId, input.idempotencyKey);
  if (existing) {return { ...queued(existing), existed: true };}
  // Only the job types the worker holds behind the provider circuit (ai queue/worker.py _provider_of) are refused.
  const block = input.whileBlocked ? undefined : input.reads ? input.reads.block : await blockOf(db, input.type);
  if (block) {
    throw new HttpError(503, "NEEDS_PERSON", "AI provider needs an operator", {
      cause: String(block.cause),
      retryAfterSec: 60,
    });
  }
  const audience: Audience = input.companyId ? "EMPLOYER" : "PERSONAL";
  const queue = queueFor(input.type, input.plan, audience);
  const amount = estimateMicro(input.type, input.plan);
  const hold = amount > 0n;
  const params: Array<unknown> = [
    crypto.randomUUID(),
    input.type,
    queue,
    input.userId,
    input.companyId ?? null,
    input.plan,
    maxAttempts(input.type),
    JSON.stringify(input.payload ?? {}),
    input.idempotencyKey ?? null,
    input.conversationId ?? null,
  ];
  const runAfter = input.runAfter;
  const delayed = runAfter !== undefined;
  const holdAt = params.length;
  if (hold) {params.push(amount.toString());}
  if (delayed) {params.push(runAfter.toISOString());}
  const openSql = delayed ? INSERT_OPEN_DELAYED : INSERT_OPEN;
  const reserveSql = delayed ? INSERT_WITH_RESERVE_DELAYED : INSERT_WITH_RESERVE;
  // In autocommit the FOR SHARE lock would end before the job is written, so the check needs a real transaction.
  if (input.liveOwner && !transaction) {throw new HttpError(500, "INTERNAL", "a live-owner enqueue needs a transaction");}
  const inTransaction: Transaction = transaction ?? ((work) => work(db));
  try {
    const row = !hold && !input.liveOwner ? await one(db, openSql, params) : await inTransaction(async (tx) => {
      await boundTransaction(tx, "3s");
      if (input.liveOwner && !(await one(tx, LIVE_OWNER, [input.userId]))) {
        throw new HttpError(401, "UNAUTHENTICATED", "sign in again");
      }
      if (!hold) {return one(tx, openSql, params);}
      // For a person's own job LIVE_OWNER already holds the lock.
      if (!input.liveOwner || audience === "EMPLOYER") {await lockOwner(tx, audience, input.companyId ?? input.userId);}
      if (input.companyId && input.conversationId && !(await one(tx, STILL_MEMBER, [input.companyId, input.userId]))) {
        throw new HttpError(404, "NOT_FOUND", "resource not found");
      }
      await ensureMonthlyGrant(tx, {
        audience,
        plan: input.plan,
        ownerId: input.companyId ?? input.userId,
        now: input.now ?? new Date(),
      });
      const held = await reserveCredits(tx, {
        userId: input.userId,
        companyId: input.companyId,
        amount,
        least: leastMicro(input.type, input.plan),
        now: input.now,
      });
      params[holdAt] = held.toString();
      return one(tx, reserveSql, params);
    });
    if (!row?.id) {throw new HttpError(500, "INTERNAL", "internal error");}
    return queued(row);
  } catch (error) {
    // A Stripe webhook holds the owner row longer than a send should wait; nothing was written, so the client retries.
    if (isLockTimeout(error)) {throw billingBusy();}
    // The chat was deleted after this request read it; nothing was written.
    if (isGoneChat(error)) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    if (!isUnique(error) || !input.idempotencyKey) {throw error;}
    const raced = await one(db, EXISTING, [input.userId, input.idempotencyKey]);
    // The earlier send's job went again in between, with its chat.
    if (!raced) {throw new HttpError(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict");}
    return { ...queued(raced), existed: true };
  }
};
