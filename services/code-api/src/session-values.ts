import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import type { PublishError } from "./publish.ts";
import { HttpError, SQLSTATE, isJsonObject } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { keySourceOf } from "./models.ts";
import type { KeySource } from "./models.ts";
import type { EventKind } from "./types.ts";

export interface ToolEnv {
  secret: string;
  origin: string;
  binding?: { fetch(input: Request): Promise<Response> };
  fetchImpl: typeof fetch;
  nowMs: () => number;
}

/** How many Code runs may run at once (CODE_MAX_RUNS_PER_USER, CODE_MAX_RUNS_TOTAL). */
export interface RunCaps {
  perUser: number;
  total: number;
}

export const DEFAULT_CAPS: RunCaps = { perUser: 2, total: 25 };

function positiveOr(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function capsOf(env: { CODE_MAX_RUNS_PER_USER?: string; CODE_MAX_RUNS_TOTAL?: string }): RunCaps {
  return {
    perUser: positiveOr(env.CODE_MAX_RUNS_PER_USER, DEFAULT_CAPS.perUser),
    total: positiveOr(env.CODE_MAX_RUNS_TOTAL, DEFAULT_CAPS.total),
  };
}

export type RunEnd = "done" | "failed" | "waiting_input" | "cancelled";

export function terminalEnd(kind: EventKind, payload: JsonObject): RunEnd | null {
  if (kind === "done") {return "done";}
  if (kind === "error") {return "failed";}
  if (kind === "status" && payload.phase === "waiting_input") {return "waiting_input";}
  return null;
}

/** A text that follows a tool call starts a new paragraph. Line breaks already at the joint count toward the two. */
export function newParagraph(before: string, text: string): string {
  const joint = before.slice(before.trimEnd().length) + text.slice(0, text.length - text.trimStart().length);
  return "\n".repeat(Math.max(0, 3 - joint.split("\n").length)) + text;
}

export function textField(value: unknown): string {
  if (!isJsonObject(value)) {return "";}
  return typeof value.text === "string" ? value.text : "";
}

/** The model of a message and what pays for it. */
export interface Pay {
  model: string | null;
  keySource: KeySource | null;
}

export function payField(value: unknown): Pay {
  if (!isJsonObject(value)) {return { model: null, keySource: null };}
  return { model: typeof value.model === "string" && value.model ? value.model : null, keySource: keySourceOf(value.keySource) };
}

export function failureOf(error: unknown): PublishError {
  if (error instanceof HttpError) {return { code: error.code, message: maskSensitiveNumbers(error.message) };}
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    if (SQLSTATE.test(error.code)) {return { code: "DATABASE_ERROR", message: "database error" };}
    return { code: error.code, message: maskSensitiveNumbers(error.message).slice(0, 500) };
  }
  return { code: "PUBLISH_FAILED", message: "the push failed" };
}
