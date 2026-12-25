/** What the person reads about a run lost through our fault (packages/contracts/error-codes.json, RUN_LOST). */

import errorCodes from "../../../packages/contracts/error-codes.json" with { type: "json" };
import type { JsonObject } from "./http.ts";

/** FREE: it cost nothing. CHANGES: it left changes to approve. CHARGED: neither, so nothing is said about cost. */
export type LostReason = "FREE" | "CHANGES" | "CHARGED";

export const isEnglish = (prompt: string): boolean => /[A-Za-z]/.test(prompt) && !/[가-힣]/.test(prompt);

export function runLost(prompt: string, reason: LostReason): JsonObject {
  const { RUN_LOST } = errorCodes;
  const sentence = reason === "FREE" ? RUN_LOST : RUN_LOST.reasons[reason];
  return { code: "RUN_LOST", message: isEnglish(prompt) ? sentence.en : sentence.ko, details: { reason } };
}
