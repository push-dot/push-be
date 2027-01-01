/** PRO and ULTRA may open Code sessions. FREE and BASIC are refused. */

import { errorResponse } from "./http.ts";

export type CodePlan = "PRO" | "ULTRA";

export const CODE_PLAN_MESSAGE = "code sessions require the PRO plan";

export function codePlan(value: unknown): CodePlan | null {
  const raw = (value === null || value === undefined) ? "" : String(value).trim().toUpperCase();
  if (raw === "PRO" || raw === "ULTRA") {return raw;}
  return null;
}

export const planRequired = (rid: string): Response => errorResponse(403, "PLAN_REQUIRED", CODE_PLAN_MESSAGE, rid, { requiredPlan: "PRO" });

/** The list of sessions and one session: they write nothing, so they may run while the plan is read. */
export const SESSION_READS = /^\/api\/v1\/code\/sessions(\/[^/]+)?$/;

/** The answer, or its failure, counts only for a plan with Code. */
export async function besidePlan(plan: Promise<unknown>, answer: Promise<Response>, rid: string): Promise<Response> {
  const [live, done] = await Promise.allSettled([plan, answer]);
  if (live.status === "rejected") {throw live.reason;}
  if (!codePlan(live.value)) {return planRequired(rid);}
  if (done.status === "rejected") {throw done.reason;}
  return done.value;
}

/** Code is off on production until CODE_ENABLED=true: the privacy policy in force does not name its AI providers. */
export const codeOff = (env: { APP_ENV?: string; CODE_ENABLED?: string }): boolean =>
  (env.APP_ENV || "production") !== "development" && env.CODE_ENABLED !== "true";

export const CODE_OFF_MESSAGE = "Code is not available yet";

/** "closed": a machine starts only before CODE_MACHINES_UNTIL. A missing or unreadable time is closed. */
export const machinesOff = (env: { CODE_MACHINES?: string; CODE_MACHINES_UNTIL?: string }, nowMs: number): boolean =>
  env.CODE_MACHINES === "closed" && !(Date.parse(env.CODE_MACHINES_UNTIL ?? "") > nowMs);

export const CODE_MACHINES_OFF_MESSAGE = "Code machines are off on this server";
