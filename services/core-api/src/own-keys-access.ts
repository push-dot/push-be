import { codePlan } from "../../code-api/src/plan.ts";
import { TERMS_1_4 } from "../../code-api/src/terms.ts";
import { HttpError } from "./http.ts";
import { switchedOff, termsApply } from "./switches.ts";
import type { Ctx } from "./types.ts";

// Whether this user may use their own model API keys.

type Refusal = "NOT_AVAILABLE" | "PLAN_REQUIRED" | "TERMS_UPDATE_REQUIRED";

/** Why this user cannot use own keys now, or null. */
export const refusalOf = (ctx: Ctx): Refusal | null => {
  if (switchedOff(ctx.env, "OWN_CODE_KEYS_ENABLED")) {return "NOT_AVAILABLE";}
  if (!codePlan(ctx.user.plan)) {return "PLAN_REQUIRED";}
  return termsApply(ctx) ? null : "TERMS_UPDATE_REQUIRED";
};

/** Before a key is saved, its agreement is stored or a run starts on it. */
export const requireOwnKeys = async (ctx: Ctx): Promise<void> => {
  const refusal = refusalOf(ctx);
  if (refusal === "NOT_AVAILABLE") {throw new HttpError(403, "FEATURE_DISABLED", "this feature is not available yet");}
  if (refusal === "PLAN_REQUIRED") {throw new HttpError(403, "PLAN_REQUIRED", "own API keys need the PRO plan", { requiredPlan: "PRO" });}
  if (refusal) {throw new HttpError(403, refusal, "agree to the current terms first", { version: TERMS_1_4 });}
};
