/** PRO and ULTRA may open Code sessions. FREE and BASIC are refused. */

export type CodePlan = "PRO" | "ULTRA";

export const CODE_PLAN_MESSAGE = "code sessions require the PRO plan";

export function codePlan(value: unknown): CodePlan | null {
  const raw = (value === null || value === undefined) ? "" : String(value).trim().toUpperCase();
  if (raw === "PRO" || raw === "ULTRA") {return raw;}
  return null;
}
