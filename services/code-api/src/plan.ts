/** PRO and ULTRA may open Code sessions. FREE and BASIC are refused. */

export type CodePlan = "PRO" | "ULTRA";

export const CODE_PLAN_MESSAGE = "code sessions require the PRO plan";

export function codePlan(value: unknown): CodePlan | null {
  const raw = (value === null || value === undefined) ? "" : String(value).trim().toUpperCase();
  if (raw === "PRO" || raw === "ULTRA") {return raw;}
  return null;
}

/** Code is off on production until CODE_ENABLED=true: the privacy policy in force does not name its AI providers. */
export const codeOff = (env: { APP_ENV?: string; CODE_ENABLED?: string }): boolean =>
  (env.APP_ENV || "production") !== "development" && env.CODE_ENABLED !== "true";

export const CODE_OFF_MESSAGE = "Code is not available yet";

/** "closed": a machine starts only before CODE_MACHINES_UNTIL. A missing or unreadable time is closed. */
export const machinesOff = (env: { CODE_MACHINES?: string; CODE_MACHINES_UNTIL?: string }, nowMs: number): boolean =>
  env.CODE_MACHINES === "closed" && !(Date.parse(env.CODE_MACHINES_UNTIL ?? "") > nowMs);

export const CODE_MACHINES_OFF_MESSAGE = "Code machines are off on this server";
