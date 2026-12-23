/** Credits charged per micro-USD of model cost. services/ai ai_usage.py CREDIT_MULTIPLIER is the same value. */
export const CREDIT_MULTIPLIER = 2.5;

const TENTHS = BigInt(CREDIT_MULTIPLIER * 10);

/** Micro-credits charged for a cost in micro-USD, rounded up. */
export const creditsFor = (costMicroUsd: bigint): bigint => (costMicroUsd * TENTHS + 9n) / 10n;

/**
 * Micro-credits a chat turn holds when it starts: more than a normal turn costs on the plan's own model. The turn
 * raises its hold before a call that needs more (services/ai queue/credits.py raise_hold). Prices are in services/ai
 * ai_usage.py; test_model_prices.py there fails when a normal turn costs more than its hold.
 */
export const CHAT_HOLD_MICRO = { FREE: 100_000n, BASIC: 250_000n, PRO: 250_000n, ULTRA: 500_000n };

/**
 * With less than its hold left, a turn on the free plan's DeepSeek model starts on what is left, down to this: the
 * dearest of 14 turns measured on 2026-12-23 took 9,234. services/ai harness/model.py CALL_FLOOR_MICRO is the same for
 * the calls after it.
 */
export const CHAT_HOLD_FLOOR_MICRO = 10_000n;

/** The micro-USD a number of micro-credits pays for, rounded down: a run key's spend limit. */
export const costCoveredBy = (micro: bigint): bigint => (micro * 10n) / TENTHS;
