import { ensureMonthlyGrant, lockOwner } from "./billing/credits.ts";
import { RUN_CHARGE_RULE } from "./credit-multiplier.ts";
import { one } from "./db.ts";
import type { Query } from "./db.ts";
import { HttpError } from "./http.ts";
import { availableMicro } from "./jobs/credits.ts";
import type { Ctx, JobCtx } from "./types.ts";

/** §6 per-run reservation ceilings in micro-credits. */
export const RUN_CAP_MICRO = new Map<string, bigint>([
  ["FREE", 1_800_000n],
  ["PRO", 12_000_000n],
  ["ULTRA", 15_000_000n],
]);

const withTransaction = async <T>(ctx: Ctx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);

/** The balance with this month's plan credits written first: a run can be a user's first act of a month. Call it in a transaction. */
export const grantedAvailableMicro = async (q: Query, userId: string, plan: string, now: Date): Promise<bigint> => {
  await lockOwner(q, "PERSONAL", userId);
  await ensureMonthlyGrant(q, { audience: "PERSONAL", plan, ownerId: userId, now });
  return availableMicro(q, userId);
};

export const availableThisMonth = (ctx: Ctx, plan: string): Promise<bigint> =>
  withTransaction(ctx, (q) => grantedAvailableMicro(q, ctx.user.id, plan, ctx.now));

/** Reserves min(plan cap, available). Returns the amount, or throws 402 when nothing is available. */
export const reserveRunCredits = async (ctx: Ctx, runId: string, plan: string): Promise<bigint> => {
  const cap = RUN_CAP_MICRO.get(plan.toUpperCase()) ?? 0n;
  return withTransaction(ctx, async (q) => {
    const available = await grantedAvailableMicro(q, ctx.user.id, plan, ctx.now);
    const amount = available < cap ? available : cap;
    if (amount <= 0n) {throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");}
    const now = ctx.now.toISOString();
    const row = await one(q,
      `INSERT INTO project_run_credits (run_id, user_id, amount_micro, status, charge_rule, created_at, updated_at)
       VALUES ($1, $2, $3, 'RESERVED', $5, $4, $4)
       ON CONFLICT (run_id) DO UPDATE SET amount_micro = EXCLUDED.amount_micro, status = 'RESERVED', charge_rule = EXCLUDED.charge_rule,
         created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, managed_key_hash = NULL, key_revoked = false, ended_at = NULL,
         limit_micro = NULL, table_micro = NULL, container_micro = NULL, settled_micro = NULL,
         input_tokens = NULL, output_tokens = NULL, cache_read_tokens = NULL, cache_write_tokens = NULL
       WHERE project_run_credits.status = 'RELEASED' RETURNING amount_micro`,
      [runId, ctx.user.id, amount.toString(), now, RUN_CHARGE_RULE]);
    if (!row) {throw new HttpError(409, "RUN_ALREADY_RESERVED", "this run already reserved credits");}
    return amount;
  });
};

/** An ended hold waits for its charge and stays. */
export const releaseRunCredits = async (ctx: JobCtx, runId: string): Promise<void> => {
  await ctx.deps.query(
    "UPDATE project_run_credits SET status = 'RELEASED', updated_at = $2 WHERE run_id = $1 AND status = 'RESERVED' AND ended_at IS NULL",
    [runId, ctx.now.toISOString()]);
};

export const managedKeyOf = async (ctx: JobCtx, runId: string): Promise<{ hash: string; revoked: boolean } | null> => {
  const row = await one(ctx.deps.query,
    "SELECT managed_key_hash, key_revoked FROM project_run_credits WHERE run_id = $1",
    [runId]);
  const hash = row ? String(row.managed_key_hash ?? "") : "";
  return hash ? { hash, revoked: row?.key_revoked === true } : null;
};
