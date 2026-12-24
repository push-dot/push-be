import { lockOwner } from "./billing/credits.ts";
import { BROWSER_MICRO_PER_HOUR } from "./code-run-prices.ts";
import { one, query } from "./db.ts";
import type { Query } from "./db.ts";
import { data, fieldError } from "./http.ts";
import { availableMicro } from "./jobs/credits.ts";
import { readObject } from "./routes/recruiting-shared.ts";
import type { CoreEnv, Ctx } from "./types.ts";

/**
 * Cloud browser time of Bot and chat, at list price x 1. The browser Worker measures a session and reports it here, more than
 * once while it is open: the row of a session (id = the Worker's charge id) only grows, so a report that comes twice changes
 * nothing. The row is an ai_usage row like the model cost, told apart by source and model.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Cloudflare's own cap for one session is far below; a larger number is a broken clock. */
const MAX_MS = 24 * 3_600_000;
const SECONDS_PER_HOUR = 3600n;

const JOB = `SELECT j.company_id, COALESCE(r.amount_micro, 0) AS held FROM ai_jobs j
  LEFT JOIN credit_reservations r ON r.job_id = j.id AND r.status = 'RESERVED'
  WHERE j.id = $1 AND (j.user_id = $2 OR j.company_id IN (SELECT company_id FROM company_members WHERE user_id = $2))`;
const SAVE = `INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source, job_id)
  VALUES ($1, $2, 'CLOUDFLARE', 'browser', true, 0, 0, $3, 'SETTLED', $4, 'browser', $5)
  ON CONFLICT (id) DO UPDATE SET cost_micro_credits = EXCLUDED.cost_micro_credits WHERE ai_usage.user_id = EXCLUDED.user_id AND ai_usage.source = 'browser'`;

/** BROWSER_MICRO_PER_HOUR replaces the price without a new build. */
const rateOf = (env: CoreEnv): bigint => {
  const own = env.BROWSER_MICRO_PER_HOUR;
  if (!own) {return BROWSER_MICRO_PER_HOUR;}
  if (/^\d{1,9}$/.test(own)) {return BigInt(own);}
  console.error("BROWSER_MICRO_PER_HOUR is not valid, the price in the code is used");
  return BROWSER_MICRO_PER_HOUR;
};

/** Whole seconds, rounded up, as Cloudflare bills them. */
export const browserCredits = (ms: number, perHour: bigint): bigint =>
  (BigInt(Math.ceil(ms / 1000)) * perHour + SECONDS_PER_HOUR - 1n) / SECONDS_PER_HOUR;

const charge = async (q: Query, ctx: Ctx, id: string, jobId: string | null, total: bigint): Promise<boolean> => {
  const userId = ctx.user.id;
  const owner = jobId ? await one(q, "SELECT company_id FROM ai_jobs WHERE id = $1", [jobId]) : null;
  const companyOfJob = owner?.company_id ? String(owner.company_id) : undefined;
  await lockOwner(q, companyOfJob ? "EMPLOYER" : "PERSONAL", companyOfJob ?? userId);
  const job = jobId ? await one(q, JOB, [jobId, userId]) : null;
  const companyId = job?.company_id ? String(job.company_id) : undefined;
  const before = BigInt(String((await one(q, "SELECT cost_micro_credits FROM ai_usage WHERE id = $1 AND user_id = $2", [id, userId]))?.cost_micro_credits ?? 0));
  // The hold of the turn that uses the browser is there to pay for it. Never more than the balance has.
  const left = await availableMicro(q, userId, companyId) + BigInt(String(job?.held ?? 0)) + before;
  const cost = [total, left].reduce((a, b) => (b < a ? b : a));
  if (cost > before) {await query(q, SAVE, [id, userId, cost.toString(), ctx.now.toISOString(), job ? jobId : null]);}
  return left > total;
};

/** POST /internal/browser/usage {id, ms, jobId}: how long the session has been open. creditsLeft false: close it. */
export const recordBrowserUsage = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const { id, ms, jobId } = body;
  if (typeof id !== "string" || !UUID.test(id)) {throw fieldError("id", "must be a UUID");}
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || ms > MAX_MS) {throw fieldError("ms", "must be the open time in ms");}
  const job = typeof jobId === "string" && UUID.test(jobId) ? jobId : null;
  const total = browserCredits(ms, rateOf(ctx.env));
  const creditsLeft = await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))((q) => charge(q, ctx, id, job, total));
  return data(200, { creditsLeft }, ctx.rid);
};
