/** Credits charged per micro-USD of model cost. services/ai ai_usage.py CREDIT_MULTIPLIER is the same value. */
export const CREDIT_MULTIPLIER = 2.5;

const TENTHS = BigInt(CREDIT_MULTIPLIER * 10);

/**
 * With less than its hold left, a chat turn on the free plan starts on what is left, down to this: the dearest of 14
 * turns measured on 2026-12-23 took 9,234. Usage past the balance is written off (services/ai queue/credits.py).
 */
export const CHAT_HOLD_FLOOR_MICRO = 10_000n;

/** Micro-credits charged for a cost in micro-USD, rounded up. */
export const creditsFor = (costMicroUsd: bigint): bigint => (costMicroUsd * TENTHS + 9n) / 10n;

/** The micro-USD a number of micro-credits pays for, rounded down: a run key's spend limit. */
export const costCoveredBy = (micro: bigint): bigint => (micro * 10n) / TENTHS;
