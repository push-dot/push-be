/**
 * Prices of the models a Code session can run on, in micro-credits per 1M tokens (input, output).
 * They are services/ai MODEL_MICRO_PER_1M (app/domain/entities/ai_usage.py) for these ids; the
 * code-run-prices test reads that file and fails when the two differ.
 */
export const CODE_MODEL_MICRO_PER_1M: ReadonlyMap<string, readonly [bigint, bigint]> = new Map([
  ["deepseek/deepseek-v4.1-flash-1017", [450_000n, 1_800_000n]],
  ["anthropic/claude-haiku-5-5", [100_000n, 500_000n]],
  ["anthropic/claude-sonnet-5-5", [2_000_000n, 10_000_000n]],
  ["openai/gpt-6-luna", [100_000n, 500_000n]],
  ["anthropic/claude-opus-5-5", [4_000_000n, 20_000_000n]],
  ["openai/gpt-6.1-terra", [1_000_000n, 5_000_000n]],
]);

export type CodeRunUsage = { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };

/**
 * Container time while a run is active, in micro-USD per 100 s, by the instance the run used, at
 * developers.cloudflare.com/containers/pricing list prices, read 2026-12-16 (vCPU $0.000020/s, $0.0000025/GiB-s, $0.00000007/GB-s):
 * standard-1 (1/2 vCPU, 4 GiB, 8 GB) and standard-2 (1 vCPU, 6 GiB, 12 GB).
 */
export const CONTAINER_MICRO_PER_100_SECONDS: ReadonlyMap<string, bigint> = new Map([
  ["standard-1", 2056n],
  ["standard-2", 3584n],
]);
/** The instance of a run whose settle names none (code-api before it sent one). */
export const DEFAULT_CONTAINER_INSTANCE = "standard-2";
/** The runner stops a run at 30 minutes, so no run is charged for longer. */
const MAX_RUN_MS = 30 * 60_000;

const ceilDiv = (value: bigint, by: bigint): bigint => (value + by - 1n) / by;

/**
 * Input and cache writes at the input rate, cache reads at a tenth of it (D8), output and reasoning
 * at the output rate. Rounded up to the next micro-credit. Null for a model without a price.
 */
export const codeRunCostMicro = (model: string, usage: CodeRunUsage): bigint | null => {
  const rates = CODE_MODEL_MICRO_PER_1M.get(model);
  if (!rates) {return null;}
  const [input, output] = rates;
  const scaled = (BigInt(usage.input) + BigInt(usage.cacheWrite)) * input * 10n
    + BigInt(usage.cacheRead) * input
    + (BigInt(usage.output) + BigInt(usage.reasoning)) * output * 10n;
  return ceilDiv(scaled, 10_000_000n);
};

/** Container cost of a run that was active for `ms` on `instance`, rounded up to the next micro-USD. Null for an instance without a price. */
export const containerCostMicro = (ms: number, instance: string = DEFAULT_CONTAINER_INSTANCE): bigint | null => {
  const rate = CONTAINER_MICRO_PER_100_SECONDS.get(instance);
  if (rate === undefined) {return null;}
  return ceilDiv(BigInt(Number.isFinite(ms) ? Math.min(Math.max(Math.floor(ms), 0), MAX_RUN_MS) : 0) * rate, 100_000n);
};
