import { one } from "./db.ts";
import type { Query } from "./db.ts";
import { HttpError } from "./http.ts";
import { availableMicro } from "./jobs/credits.ts";
import type { Ctx } from "./types.ts";

/** §6 per-run reservation ceilings in micro-credits. */
export const RUN_CAP_MICRO = new Map<string, bigint>([
  ["FREE", 1_800_000n],
  ["PRO", 12_000_000n],
  ["ULTRA", 15_000_000n],
]);

/** D8: cache reads at 0.1x the input rate (2 micro/token), everything else as today. */
export const costMicro = (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): bigint =>
  BigInt(usage.input) * 2n + BigInt(usage.cacheWrite) * 2n + BigInt(usage.output) * 8n + (BigInt(usage.cacheRead) * 2n) / 10n;

const withTransaction = async <T>(ctx: Ctx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);

/** Reserves min(plan cap, available). Returns the amount, or throws 402 when nothing is available. */
export const reserveRunCredits = async (ctx: Ctx, runId: string, plan: string): Promise<bigint> => {
  const cap = RUN_CAP_MICRO.get(plan.toUpperCase()) ?? 0n;
  return withTransaction(ctx, async (q) => {
    const available = await availableMicro(q, ctx.user.id);
    const amount = available < cap ? available : cap;
    if (amount <= 0n) {throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");}
    const now = ctx.now.toISOString();
    const row = await one(q,
      `INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'RESERVED', $4, $4)
       ON CONFLICT (run_id) DO NOTHING RETURNING amount_micro`,
      [runId, ctx.user.id, amount.toString(), now]);
    if (!row) {throw new HttpError(409, "RUN_ALREADY_RESERVED", "this run already reserved credits");}
    return amount;
  });
};

export const releaseRunCredits = async (ctx: Ctx, runId: string): Promise<void> => {
  await ctx.deps.query(
    "UPDATE project_run_credits SET status = 'RELEASED', updated_at = $2 WHERE run_id = $1 AND status = 'RESERVED'",
    [runId, ctx.now.toISOString()]);
};

export const recordManagedKey = async (ctx: Ctx, runId: string, hash: string): Promise<void> => {
  await ctx.deps.query(
    "UPDATE project_run_credits SET managed_key_hash = $2, updated_at = $3 WHERE run_id = $1",
    [runId, hash, ctx.now.toISOString()]);
};

export const managedKeyOf = async (ctx: Ctx, runId: string): Promise<{ hash: string; revoked: boolean } | null> => {
  const row = await one(ctx.deps.query,
    "SELECT managed_key_hash, key_revoked FROM project_run_credits WHERE run_id = $1",
    [runId]);
  const hash = row ? String(row.managed_key_hash ?? "") : "";
  return hash ? { hash, revoked: row?.key_revoked === true } : null;
};

export const markKeyRevoked = async (ctx: Ctx, runId: string): Promise<void> => {
  await ctx.deps.query(
    "UPDATE project_run_credits SET key_revoked = true, updated_at = $2 WHERE run_id = $1",
    [runId, ctx.now.toISOString()]);
};

export type RunUsage = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Charges the reported usage against the reservation. A second call is a no-op. */
export const settleRunCredits = async (ctx: Ctx, run: { id: string; user_id: string }, usage: RunUsage): Promise<bigint | null> =>
  withTransaction(ctx, async (q) => {
    const now = ctx.now.toISOString();
    const claimed = await one(q,
      `UPDATE project_run_credits
         SET status = 'SETTLED', settled_micro = LEAST($2::bigint, amount_micro),
             input_tokens = $3, output_tokens = $4, cache_read_tokens = $5, cache_write_tokens = $6, updated_at = $7
       WHERE run_id = $1 AND status = 'RESERVED'
       RETURNING settled_micro`,
      [run.id, costMicro(usage).toString(), usage.input, usage.output, usage.cacheRead, usage.cacheWrite, now]);
    if (!claimed) {return null;}
    const charged = BigInt(String(claimed.settled_micro ?? "0"));
    await q(
      "UPDATE cli_runs SET revision = revision + 1, input_tokens = $3, output_tokens = $4, cache_read_tokens = $5, cache_write_tokens = $6, credit_used = $7, updated_at = $8 WHERE id = $1 AND user_id = $2",
      [run.id, run.user_id, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, charged.toString(), now]);
    await one(q,
      `INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source, cache_read_tokens)
       VALUES ($1, $2, 'OPENROUTER', 'project-run', true, $3, $4, $5, 'SETTLED', $6, 'project_run', $7)`,
      [crypto.randomUUID(), run.user_id, usage.input, usage.output, charged.toString(), now, usage.cacheRead]);
    return charged;
  });
