/**
 * A run is charged what OpenRouter reports for its key (run-settle.ts). These prices only size the hold of an ended run and
 * stand in for a missing cost. Micro-USD per 1M tokens: input, output, cache read, cache write. They are services/ai
 * MODEL_MICRO_PER_1M (app/domain/entities/ai_usage.py); the code-runs test reads that file and fails when the two differ.
 */
type Rates = readonly [bigint, bigint, bigint, bigint];
const SONNET: Rates = [2_000_000n, 10_000_000n, 100_000n, 2_500_000n];
export const CODE_MODEL_MICRO_PER_1M: ReadonlyMap<string, Rates> = new Map([
  ["deepseek/deepseek-v4.1-flash-1017", [450_000n, 1_800_000n, 9000n, 450_000n]],
  ["anthropic/claude-haiku-5-5", [100_000n, 500_000n, 10_000n, 125_000n]],
  ["anthropic/claude-sonnet-5-5", SONNET],
  ["openai/gpt-6-luna", [100_000n, 500_000n, 10_000n, 125_000n]],
  ["anthropic/claude-opus-5-5", [4_000_000n, 20_000_000n, 200_000n, 5_000_000n]],
  ["openai/gpt-6.1-terra", [1_000_000n, 5_000_000n, 50_000n, 1_250_000n]],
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
/** Cloudflare Browser Run, 0.09 dollars an hour in micro-USD, read 2026-12-23. The setting of the same name replaces it (browser-charge.ts). */
export const BROWSER_MICRO_PER_HOUR = 90_000n;
/** The instance of a run whose settle names none (code-api before it sent one). */
export const DEFAULT_CONTAINER_INSTANCE = "standard-2";
/** The runner stops a run at 30 minutes, so no run is charged for longer. */
const MAX_RUN_MS = 30 * 60_000;

const ceilDiv = (value: bigint, by: bigint): bigint => (value + by - 1n) / by;

const tableCost = ([input, output, read, write]: Rates, usage: Omit<CodeRunUsage, "reasoning">): bigint =>
  ceilDiv(BigInt(usage.input) * input + BigInt(usage.output) * output + BigInt(usage.cacheRead) * read + BigInt(usage.cacheWrite) * write, 1_000_000n);

/** The table cost of a Code run in micro-USD, rounded up; reasoning is billed as output. Null for a model without a price. */
export const codeRunCostMicro = (model: string, usage: CodeRunUsage): bigint | null => {
  const rates = CODE_MODEL_MICRO_PER_1M.get(model);
  return rates ? tableCost(rates, { ...usage, output: usage.output + usage.reasoning }) : null;
};

/** The same for a project run. Its workflow names no model, so claude-code-action picks its default, a Sonnet. */
export const projectRunCostMicro = (usage: Omit<CodeRunUsage, "reasoning">): bigint => tableCost(SONNET, usage);

/** Container cost of a run that was active for `ms` on `instance`, rounded up to the next micro-USD. Null for an instance without a price. */
export const containerCostMicro = (ms: number, instance: string = DEFAULT_CONTAINER_INSTANCE): bigint | null => {
  const rate = CONTAINER_MICRO_PER_100_SECONDS.get(instance);
  if (rate === undefined) {return null;}
  return ceilDiv(BigInt(Number.isFinite(ms) ? Math.min(Math.max(Math.floor(ms), 0), MAX_RUN_MS) : 0) * rate, 100_000n);
};

/** Container cost of the longest run on `instance`: all a run on the user's own API key can cost in credits (x RUN_CONTAINER_MULTIPLIER, 1). */
export const containerHoldMicro = (instance: string): bigint => containerCostMicro(MAX_RUN_MS, instance) ?? 0n;
