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
export const STALE_MS = 45 * 60_000;
/** A cost still missing this long after the end counts as missing. */
const MISSING_AFTER_MS = 10 * 60_000;
/** A dead run told no token count, so there is no estimate either: wait longer for its cost. */
const UNKNOWN_AFTER_MS = 24 * 60 * 60_000;
const JOB_BATCH = 50;
/** The end of a run deletes its key at once. One still there after this long was missed. */
const KEY_LEFT_MS = 60 * 60_000;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
/** Lost Code runs that are free per KST day and account. Further ones are charged like any run. */
const LOST_FREE_PER_DAY = 2;
const NO_TOKENS: RunTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const kstDayStart = (now: Date): Date => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  return new Date(Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS);
};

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
    [runId, userId, row.model, row.input_tokens ?? 0, row.output_tokens ?? 0, charged.toString(), now, kind, row.cache_read_tokens ?? 0, row.own_key]);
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

type CodeRun = { id: string; userId: string };
export type LostKind = "runner_gone" | "container_gone";

const lostFreeToday = async (q: Query, userId: string, now: Date): Promise<number> => {
  const row = await one(q, "SELECT count(*)::int AS n FROM code_run_credits WHERE user_id = $1 AND lost_free AND lost_at >= $2",
    [userId, kstDayStart(now).toISOString()]);
  return Number(row?.n ?? 0);
};

/** Makes the run cost nothing, also when it was charged already. Its token counts stay. */
const chargeNothing = async (ctx: KeyCtx, q: Query, run: CodeRun, usage: RunTokens): Promise<void> => {
  await endRun({ env: ctx.env, deps: { ...ctx.deps, query: q } }, "code_run", run, usage, { table: 0n, container: 0n });
  if (await chargeRun(q, "code_run", run.id, { model: 0n, container: 0n }, nowOf(ctx)) !== null) {return;}
  await q("UPDATE code_run_credits SET settled_micro = 0, updated_at = $2 WHERE run_id = $1", [run.id, nowOf(ctx).toISOString()]);
  await q("UPDATE ai_usage SET cost_micro_credits = 0 WHERE id = $1 AND user_id = $2", [run.id, run.userId]);
};

/** Our own cost of a free lost run, in one log line; its key is read a last time and deleted. */
const closeLostRun = async (ctx: KeyCtx, run: CodeRun, kind: LostKind, ordinal: number, hash: string, containerMicro: bigint): Promise<void> => {
  const spent = hash ? await spendOf(ctx, hash) : 0n;
  console.info(JSON.stringify({ event: "code_run_lost", runId: run.id, kind, ordinalToday: ordinal, spentMicro: spent === null ? null : String(spent), containerMicro: String(containerMicro) }));
  if (hash) {await dropRunKey(ctx, "code_run", run.id, hash);}
};

/**
 * Decides once what a Code run lost through our fault costs, and charges nothing when it is free; true then.
 * Not free: a run that left changes to deliver, one the person stopped, and any past the day's limit.
 */
export const freeLostRun = async (ctx: KeyCtx, run: CodeRun, kind: LostKind, usage: RunTokens = NO_TOKENS, containerMicro = 0n): Promise<boolean> => {
  const made = await inTransaction(ctx, async (q) => {
    await lockOwner(q, "PERSONAL", run.userId);
    const row = await one(q,
      "SELECT status, ended_at, delivers, stopped, lost_free, managed_key_hash FROM code_run_credits WHERE run_id = $1 AND user_id = $2 FOR UPDATE",
      [run.id, run.userId]);
    // Asked again, as after an answer that got lost.
    if (row?.lost_free === true) {return { free: true, ordinal: 0, hash: "" };}
    if (!row || row.status !== "RESERVED" || row.ended_at || row.stopped === true || row.lost_free === false) {return { free: false, ordinal: 0, hash: "" };}
    const now = nowOf(ctx);
    if (row.delivers === true) {
      // Kept, so that changes that cannot be opened after all still make the run free (setDelivers).
      await q("UPDATE code_run_credits SET lost_at = COALESCE(lost_at, $2) WHERE run_id = $1", [run.id, now.toISOString()]);
      return { free: false, ordinal: 0, hash: "" };
    }
    const ordinal = await lostFreeToday(q, run.userId, now) + 1;
    const free = ordinal <= LOST_FREE_PER_DAY;
    await q("UPDATE code_run_credits SET lost_at = $2, lost_free = $3 WHERE run_id = $1", [run.id, now.toISOString(), free]);
    if (free) {await chargeNothing(ctx, q, run, usage);}
    return { free, ordinal, hash: free ? String(row.managed_key_hash ?? "") : "" };
  });
  if (made.ordinal && made.free) {await closeLostRun(ctx, run, kind, made.ordinal, made.hash, containerMicro);}
  return made.free;
};

/**
 * Whether the run has changes the person can open and approve. Saying so again changes nothing. When a lost run's
 * changes turn out not to open, it is as free as a lost run without them.
 */
export const setDelivers = async (ctx: KeyCtx, run: CodeRun, delivers: boolean): Promise<void> => {
  if (delivers) {
    await query(ctx.deps.query, "UPDATE code_run_credits SET delivers = true WHERE run_id = $1 AND user_id = $2", [run.id, run.userId]);
    return;
  }
  const made = await inTransaction(ctx, async (q) => {
    await lockOwner(q, "PERSONAL", run.userId);
    const row = await one(q,
      "UPDATE code_run_credits SET delivers = false WHERE run_id = $1 AND user_id = $2 AND delivers RETURNING lost_at, lost_free, stopped, managed_key_hash, container_micro",
      [run.id, run.userId]);
    if (!row?.lost_at || row.lost_free === true || row.stopped === true) {return null;}
    const now = nowOf(ctx);
    const ordinal = await lostFreeToday(q, run.userId, now) + 1;
    if (ordinal > LOST_FREE_PER_DAY) {return null;}
    await q("UPDATE code_run_credits SET lost_at = $2, lost_free = true WHERE run_id = $1", [run.id, now.toISOString()]);
    await chargeNothing(ctx, q, run, NO_TOKENS);
    return { ordinal, hash: String(row.managed_key_hash ?? ""), container: micro(row.container_micro) };
  });
  if (made) {await closeLostRun(ctx, run, "runner_gone", made.ordinal, made.hash, made.container);}
};

const settleRow = async (ctx: KeyCtx, kind: RunKind, row: Row): Promise<void> => {
  const runId = String(row.run_id);
  // A Code run that never reported its end was lost with its runner.
  if (kind === "code_run" && !row.ended_at && await freeLostRun(ctx, { id: runId, userId: String(row.user_id) }, "runner_gone")) {return;}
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

const dropLeftKeys = async (ctx: KeyCtx, kind: RunKind): Promise<void> => {
  const { rows } = await query(ctx.deps.query,
    `SELECT run_id, managed_key_hash FROM ${TABLES[kind]}
      WHERE status <> 'RESERVED' AND managed_key_hash <> '' AND NOT key_revoked AND updated_at < $1 ORDER BY updated_at LIMIT ${JOB_BATCH}`,
    [new Date(nowOf(ctx).getTime() - KEY_LEFT_MS).toISOString()]);
  const done = await Promise.allSettled(rows.map((row) => dropRunKey(ctx, kind, String(row.run_id), String(row.managed_key_hash))));
  for (const one_ of done) {
    if (one_.status === "rejected") {console.error(`run key not deleted: ${errorForLog(one_.reason)}`);}
  }
};

/** Hourly: every ended run whose charge is still open, and Code runs whose runner never reported back. Then keys left behind. */
export const settleDueRuns = async (ctx: KeyCtx): Promise<void> => {
  for (const kind of ["code_run", "project_run"] as const) {
    await settleRows(ctx, kind, (await dueOf(ctx, kind, null)).rows);
    await dropLeftKeys(ctx, kind);
  }
};
