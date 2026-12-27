import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { HttpError, isJsonObject } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { SandboxError } from "./sandbox.ts";

export class RunError extends Error {
  readonly code: string;
  readonly details: JsonObject | null;
  constructor(code: string, message: string, details: JsonObject | null = null) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export const codeOf = (reason: unknown): string => (reason instanceof RunError ? reason.code : "");

/** Refusals of a run start whose details the app shows. */
const WITH_DETAILS: ReadonlySet<string> = new Set([
  "CODE_LIMIT_REACHED", "CODE_KEY_REQUIRED", "CODE_KEY_REFUSED", "CONNECTION_CONSENT_REQUIRED", "TERMS_UPDATE_REQUIRED",
]);

export function failureOf(error: unknown, timedOut: boolean, scrub: (text: string) => string): JsonObject {
  if (timedOut) {return { code: "RUN_TIMEOUT", message: "the run took longer than 30 minutes" };}
  if (error instanceof RunError || error instanceof SandboxError) {
    const failure: JsonObject = { code: error.code, message: maskSensitiveNumbers(scrub(error.message)) };
    if (error instanceof RunError && error.details) {failure.details = error.details;}
    return failure;
  }
  if (error instanceof HttpError) {
    const failure: JsonObject = { code: error.code, message: maskSensitiveNumbers(scrub(error.message)) };
    if (WITH_DETAILS.has(error.code) && isJsonObject(error.details)) {failure.details = error.details;}
    return failure;
  }
  return { code: "RUN_FAILED", message: "the run failed" };
}
