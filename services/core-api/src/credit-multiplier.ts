/** Credits charged per micro-USD of cost. services/ai ai_usage.py has the same three values. */
export const CREDIT_MULTIPLIER = 2.5;
/** The model cost of a Code or project run. */
export const RUN_MODEL_MULTIPLIER = 3;
/** The container time of a Code run. */
export const RUN_CONTAINER_MULTIPLIER = 1;

const tenths = (multiplier: number): bigint => BigInt(multiplier * 10);
const TENTHS = tenths(CREDIT_MULTIPLIER);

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

export type RunCost = { model: bigint; container: bigint };

/** The rule a new run is charged by; its row keeps it (charge_rule). Rule 1 took both costs x CREDIT_MULTIPLIER. */
export const RUN_CHARGE_RULE = 2;

/** Micro-credits charged for a run's costs in micro-USD: added first, rounded up once. */
export const runCreditsFor = ({ model, container }: RunCost, rule = RUN_CHARGE_RULE): bigint => rule === 1
  ? creditsFor(model + container)
  : (model * tenths(RUN_MODEL_MULTIPLIER) + container * tenths(RUN_CONTAINER_MULTIPLIER) + 9n) / 10n;

/** The model cost in micro-USD that a run's micro-credits pay for, rounded down: the spend limit of its key. */
export const runModelCostCoveredBy = (micro: bigint): bigint => (micro * 10n) / tenths(RUN_MODEL_MULTIPLIER);
