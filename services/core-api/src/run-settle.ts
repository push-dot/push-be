import { errorForLog } from "./error-log.ts";
import { lockOwner } from "./billing/credits.ts";
import { runCreditsFor } from "./credit-multiplier.ts";
import type { RunCost } from "./credit-multiplier.ts";
import { one, query } from "./db.ts";
import type { Query, Row } from "./db.ts";
import { availableMicro } from "./jobs/credits.ts";
import { disableRunKey, revokeRunKey, runKeyUsageMicro } from "./openrouter-keys.ts";
import type { KeyCtx } from "./openrouter-keys.ts";

/**
 * A run costs what OpenRouter reports for the run's own key, x RUN_MODEL_MULTIPLIER; a Code run adds its container time.
 * The number is mostly complete 5 s after the last request, but one request of a real run came in more than 20 s late
 * (2026-12-23). So a run first ends (endRun, closeSoon) and is charged at least five minutes later, once: by the
 * hourly job, or before the user's next Code run. No job of its own, so an idle database can sleep.
 */
export type RunKind = "code_run" | "project_run";
export type RunTokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

const TABLES = { code_run: "code_run_credits", project_run: "project_run_credits" } as const;
const MODELS = { code_run: "model, own_key", project_run: "'project-run' AS model, NULL AS own_key" } as const;
const COLUMNS = "run_id, user_id, managed_key_hash, created_at, ended_at, charge_rule, table_micro, container_micro, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens";

const FINAL_AFTER_MS = 5 * 60_000;
/** Long enough for a first look at the spend, which only sizes the hold. */
const LOOK_AFTER_MS = 8000;
/** A Code run is capped at 30 minutes. A reservation older than this belongs to a run whose runner died. */
const STALE_MS = 45 * 60_000;
/** A cost still missing this long after the end counts as missing. */
const MISSING_AFTER_MS = 10 * 60_000;
/** A dead run told no token count, so there is no estimate either: wait longer for its cost. */
const UNKNOWN_AFTER_MS = 24 * 60 * 60_000;
const JOB_BATCH = 50;

const nowOf = (ctx: KeyCtx): Date => ctx.deps.now?.() ?? new Date();
const pause = (ctx: KeyCtx, ms: number): Promise<void> =>
  ctx.deps.sleep ? ctx.deps.sleep(ms) : new Promise((resolve) => { setTimeout(resolve, ms); });
const inTransaction = async <T>(ctx: KeyCtx, work: (q: Query) => Promise<T>): Promise<T> =>
  ctx.deps.transaction ? ctx.deps.transaction(work) : work(ctx.deps.query);
const micro = (value: unknown): bigint => BigInt(String(value ?? 0));
const least = (...values: Array<bigint>): bigint => values.reduce((a, b) => (b < a ? b : a));

/** The run is over: keeps its token counts and lowers the hold to twice the estimate, so the next message is not refused. False when it ended before. */
export const endRun = async (
  ctx: KeyCtx, kind: RunKind, run: { id: string; userId: string }, usage: RunTokens, cost: { table: bigint; container: bigint },
): Promise<boolean> => {
  const hold = (rule?: number): string | null =>
    cost.table > 0n ? runCreditsFor({ model: cost.table * 2n, container: cost.container }, rule).toString() : null;
  const now = nowOf(ctx).toISOString();
  const row = await one(ctx.deps.query,
    `UPDATE ${TABLES[kind]} SET ended_at = $3, limit_micro = amount_micro, amount_micro = LEAST(amount_micro, CASE charge_rule WHEN 1 THEN $11::bigint ELSE $4::bigint END),
       table_micro = $5, container_micro = $6, input_tokens = $7, output_tokens = $8, cache_read_tokens = $9, cache_write_tokens = $10, updated_at = $3
     WHERE run_id = $1 AND user_id = $2 AND status = 'RESERVED' AND ended_at IS NULL RETURNING run_id`,
    [run.id, run.userId, now, hold(), cost.table.toString(), cost.container.toString(), usage.input, usage.output, usage.cacheRead, usage.cacheWrite, hold(1)]);
  return row !== null;
};

/** Writes the charge of a run and its usage row. Null when the run is charged already, so it never happens twice. */
export const chargeRun = async (q: Query, kind: RunKind, runId: string, cost: RunCost, at: Date): Promise<bigint | null> => {
  const row = await one(q,
    `SELECT ${COLUMNS}, ${MODELS[kind]}, amount_micro, COALESCE(limit_micro, amount_micro) AS limit_micro
       FROM ${TABLES[kind]} WHERE run_id = $1 AND status = 'RESERVED' FOR UPDATE`, [runId]);
  if (!row) {return null;}
  const userId = String(row.user_id);
  // Never more than was held at the start, nor more than the balance still has.
  const price = runCreditsFor(cost, Number(row.charge_rule));
  const free = price > 0n ? await availableMicro(q, userId) : 0n;
  const charged = least(price, micro(row.limit_micro), micro(row.amount_micro) + (free > 0n ? free : 0n));
  const now = at.toISOString();
  await q(`UPDATE ${TABLES[kind]} SET status = 'SETTLED', settled_micro = $2, updated_at = $3 WHERE run_id = $1`, [runId, charged.toString(), now]);
  if (kind === "project_run") {
    await q(
      "UPDATE cli_runs SET revision = revision + 1, input_tokens = $3, output_tokens = $4, cache_read_tokens = $5, cache_write_tokens = $6, credit_used = $7, updated_at = $8 WHERE id = $1 AND user_id = $2",
      [runId, userId, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens, charged.toString(), now]);
  }
  await q(
    `INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source, cache_read_tokens)
     VALUES ($1, $2, COALESCE($10, 'OPENROUTER'), $3, true, $4, $5, $6, 'SETTLED', $7, $8, $9)`,
    [crypto.randomUUID(), userId, row.model, row.input_tokens ?? 0, row.output_tokens ?? 0, charged.toString(), now, kind, row.cache_read_tokens ?? 0, row.own_key]);
  return charged;
};

/** Deletes the key of a run that needs its number no more. */
export const dropRunKey = async (ctx: KeyCtx, kind: RunKind, runId: string, hash: string): Promise<void> => {
  if (await revokeRunKey(ctx, hash)) {
    await query(ctx.deps.query, `UPDATE ${TABLES[kind]} SET key_revoked = true, updated_at = $2 WHERE run_id = $1`, [runId, nowOf(ctx).toISOString()]);
  }
};

const spendOf = async (ctx: KeyCtx, hash: string): Promise<bigint | null> =>
  await disableRunKey(ctx, hash) ? runKeyUsageMicro(ctx, hash).catch(() => null) : null;

const settleRow = async (ctx: KeyCtx, kind: RunKind, row: Row): Promise<void> => {
  const runId = String(row.run_id);
  const hash = String(row.managed_key_hash ?? "");
  const table = micro(row.table_micro);
  let cost = hash ? await spendOf(ctx, hash) : 0n;
  if (cost === null || (cost === 0n && table > 0n)) {
    const age = nowOf(ctx).getTime() - new Date(String(row.ended_at ?? row.created_at)).getTime();
    if (hash && age < (row.ended_at ? MISSING_AFTER_MS : UNKNOWN_AFTER_MS)) {return;}
    console.error(`run cost missing, charged by the price table: ${kind} ${runId}`);
    cost = table;
  }
  const total = { model: cost, container: micro(row.container_micro) };
  await inTransaction(ctx, async (q) => {
    await lockOwner(q, "PERSONAL", String(row.user_id));
    await chargeRun(q, kind, runId, total, nowOf(ctx));
  });
  if (hash) {await dropRunKey(ctx, kind, runId, hash);}
};

const settleRows = async (ctx: KeyCtx, kind: RunKind, rows: Array<Row>): Promise<void> => {
  const done = await Promise.allSettled(rows.map((row) => settleRow(ctx, kind, row)));
  for (const one_ of done) {
    if (one_.status === "rejected") {console.error(`run settlement failed: ${errorForLog(one_.reason)}`);}
  }
};

/** After the answer went out: turns the key off, and sizes the hold of a run without a token count by a first look at its spend. */
export const closeSoon = (ctx: KeyCtx, kind: RunKind, runId: string): void => {
  ctx.deps.waitUntil?.((async () => {
    const row = await one(ctx.deps.query, `SELECT managed_key_hash, charge_rule, table_micro, container_micro FROM ${TABLES[kind]} WHERE run_id = $1`, [runId]);
    const hash = String(row?.managed_key_hash ?? "");
    if (!row || !hash || !await disableRunKey(ctx, hash) || micro(row.table_micro) > 0n) {return;}
    await pause(ctx, LOOK_AFTER_MS);
    const spent = await runKeyUsageMicro(ctx, hash);
    if (spent === null) {return;}
    await query(ctx.deps.query, `UPDATE ${TABLES[kind]} SET amount_micro = LEAST(amount_micro, $2::bigint) WHERE run_id = $1 AND status = 'RESERVED'`,
      [runId, runCreditsFor({ model: spent * 2n, container: micro(row.container_micro) }, Number(row.charge_rule)).toString()]);
  })().catch((error: unknown) => { console.error(`run key not closed: ${errorForLog(error)}`); }));
};

const dueOf = (ctx: KeyCtx, kind: RunKind, userId: string | null): Promise<{ rows: Array<Row> }> => {
  const now = nowOf(ctx).getTime();
  // A project run is only over when GitHub says so.
  const dead = kind === "code_run" ? "OR (ended_at IS NULL AND created_at < $2)" : "AND $2::timestamptz IS NOT NULL";
  return query(ctx.deps.query,
    `SELECT ${COLUMNS} FROM ${TABLES[kind]}
      WHERE status = 'RESERVED' AND (ended_at < $1 ${dead}) AND ($3::uuid IS NULL OR user_id = $3::uuid) ORDER BY created_at LIMIT ${JOB_BATCH}`,
    [new Date(now - FINAL_AFTER_MS).toISOString(), new Date(now - STALE_MS).toISOString(), userId]);
};

/** Before a user's next Code run: charges their runs that are long over. */
export const settleLeftRuns = async (ctx: KeyCtx, userId: string): Promise<void> => {
  await settleRows(ctx, "code_run", (await dueOf(ctx, "code_run", userId)).rows);
};

/** Hourly: every ended run whose charge is still open, and Code runs whose runner never reported back. */
export const settleDueRuns = async (ctx: KeyCtx): Promise<void> => {
  for (const kind of ["code_run", "project_run"] as const) {
    await settleRows(ctx, kind, (await dueOf(ctx, kind, null)).rows);
  }
};
