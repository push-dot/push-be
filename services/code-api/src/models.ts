/**
 * Models a Code session may run on, by plan. Each plan includes every model of the plans above it in this list.
 * Code is PRO and ULTRA only (plan.ts), so FREE has no tier here. New tiers and models are added here only.
 * Fable and Astera are not offered in Code. Ids use the hyphen form services/ai config.py uses; OpenRouter resolves
 * it to its dotted id (anthropic/claude-sonnet-5-5 -> anthropic/claude-sonnet-5.5), checked 2026-12-16.
 */

import { HttpError, fieldError } from "./http.ts";

interface Tier {
  plan: string;
  models: ReadonlyArray<string>;
  defaultModel: string;
}

const TIERS: ReadonlyArray<Tier> = [
  {
    plan: "PRO",
    models: ["deepseek/deepseek-v4.1-flash-1017", "anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-6-luna"],
    defaultModel: "anthropic/claude-sonnet-5-5",
  },
  { plan: "ULTRA", models: ["anthropic/claude-opus-5-5", "openai/gpt-6.1-terra"], defaultModel: "anthropic/claude-opus-5-5" },
];

const tierIndex = (plan: string): number => TIERS.findIndex((tier) => tier.plan === plan.trim().toUpperCase());

/** Every model the plan may pick, lowest tier first. Empty for an unknown plan. */
export function allowedModels(plan: string): Array<string> {
  const index = tierIndex(plan);
  return index < 0 ? [] : TIERS.slice(0, index + 1).flatMap((tier) => [...tier.models]);
}

export function defaultModel(plan: string): string | null {
  const index = tierIndex(plan);
  return index < 0 ? null : TIERS[index]?.defaultModel ?? null;
}

/**
 * The model to run. Missing means the plan default when `fallback` is set, else null.
 * An id no tier lists is 400. A listed id above the plan is 403 MODEL_NOT_ALLOWED.
 */
export function modelFor(plan: string, value: unknown, fallback: boolean): string | null {
  if (value === undefined || value === null || value === "") {return fallback ? defaultModel(plan) : null;}
  if (typeof value !== "string") {throw fieldError("model", "must be a string");}
  const model = value.trim();
  const owner = TIERS.find((tier) => tier.models.includes(model));
  if (!owner) {throw fieldError("model", "unknown model");}
  if (!allowedModels(plan).includes(model)) {
    throw new HttpError(403, "MODEL_NOT_ALLOWED", "model is not included in this plan", { field: "model", requiredPlan: owner.plan });
  }
  return model;
}
