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
