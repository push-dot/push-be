import { CHAT_HOLD_FLOOR_MICRO, creditsFor } from "../credit-multiplier.ts";
import { HttpError } from "../http.ts";

export type JobType = "chat" | "employer_ai" | "document" | "fit" | "ingest" | "notify";

export type QueueName = "q:chat:priority" | "q:chat" | "q:agent:priority" | "q:agent" | "q:document" | "q:ingest" | "q:notify" | "q:dead";

export type Plan = "FREE" | "BASIC" | "PRO" | "ULTRA";

export type Audience = "PERSONAL" | "EMPLOYER";

export type Gate = "employer_interview" | "pdf_attachment" | "code_session";

const ESTIMATE_MICRO: Record<JobType, bigint> = {
  chat: 0n, // unused: chat reserves from CHAT_RESERVE_MICRO
  employer_ai: 120_000n,
  document: 80_000n,
  fit: 20_000n,
  ingest: 0n,
  notify: 0n,
};

// Estimates are model cost in micro-USD; estimateMicro holds them at CREDIT_MULTIPLIER.
// Chat holds at least the p95 of settled chat jobs at the per-model prices in services/ai ai_usage.py
// (staging ai_usage, 226 settled jobs, 2026-12-14): FREE deepseek 120,556, PRO sonnet 581,646, ULTRA opus 1,163,292.
// test_model_prices.py in services/ai fails when these fall below that. BASIC (employer) runs sonnet like PRO.
const CHAT_RESERVE_MICRO: Record<Plan, bigint> = {
  FREE: 125_000n,
  BASIC: 600_000n,
  PRO: 600_000n,
  ULTRA: 1_200_000n,
};

const DEPTH_LIMIT: Record<Plan, number> = {
  FREE: 20,
  BASIC: 40,
  PRO: 200,
  ULTRA: 1000,
};

const MAX_ATTEMPTS: Record<JobType, number> = {
  chat: 4,
  employer_ai: 4,
  document: 3,
  fit: 3,
  ingest: 4,
  notify: 5,
};

const PLAN_RANK: Record<Plan, number> = { FREE: 0, BASIC: 1, PRO: 2, ULTRA: 3 };

const REQUIRED_PLAN: Record<Gate, { plan: Plan; message: string }> = {
  employer_interview: { plan: "PRO", message: "interview requires the PRO plan" },
  pdf_attachment: { plan: "ULTRA", message: "pdf attachments require the ULTRA plan" },
  code_session: { plan: "PRO", message: "code sessions require the PRO plan" },
};

export const planTier = (value: unknown): Plan => {
  const raw = (value === null || value === undefined) ? "" : String(value).trim().toUpperCase();
  if (raw === "BASIC" || raw === "PRO" || raw === "ULTRA" || raw === "FREE") {return raw;}
  return "FREE";
};

export const assertPlanAllows = (plan: unknown, gate: Gate): void => {
  const need = REQUIRED_PLAN[gate];
  if (PLAN_RANK[planTier(plan)] < PLAN_RANK[need.plan]) {
    throw new HttpError(403, "PLAN_REQUIRED", need.message, { requiredPlan: need.plan });
  }
};

export const estimateMicro = (type: JobType, plan: Plan): bigint => {
  if (type === "chat") {return creditsFor(CHAT_RESERVE_MICRO[plan]);}
  const base = ESTIMATE_MICRO[type];
  if (plan === "ULTRA") {return creditsFor(base * 2n);}
  if (plan === "PRO") {return creditsFor(base + base / 2n);}
  return creditsFor(base);
};

/** The least a job may hold when the balance does not cover its estimate. A chat job on FREE runs on DeepSeek. */
export const leastMicro = (type: JobType, plan: Plan): bigint =>
  type === "chat" && plan === "FREE" ? CHAT_HOLD_FLOOR_MICRO : estimateMicro(type, plan);

export const queueDepthLimit = (plan: Plan): number => DEPTH_LIMIT[plan];

export const maxAttempts = (type: JobType): number => MAX_ATTEMPTS[type];

export const queueFor = (type: JobType, plan: Plan, audience: Audience): QueueName => {
  if (type === "notify") {return "q:notify";}
  if (type === "ingest") {return "q:ingest";}
  if (type === "document" || type === "fit") {return "q:document";}
  const priority = (audience === "EMPLOYER" && (plan === "PRO" || plan === "ULTRA"))
    || (audience === "PERSONAL" && plan === "ULTRA");
  // push-agent consumes q:agent*, push-bot q:chat*: an employer turn never waits behind consumer chat.
  if (type === "employer_ai") {return priority ? "q:agent:priority" : "q:agent";}
  return priority ? "q:chat:priority" : "q:chat";
};

export const RETRY_AFTER_SEC = 30;
