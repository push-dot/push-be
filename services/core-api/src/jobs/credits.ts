import { readRefillDay } from "../billing/credits.ts";
import type { Query } from "../db.ts";
import { isMissingRelation, one } from "../db.ts";
import { HttpError } from "../http.ts";

/** The managed AI usage limit counts per UTC calendar month. */
export const nextMonthlyReset = (now: Date): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();

const asBig = (value: unknown): bigint => {
  if (typeof value === "bigint") {return value;}
  if (value === null || value === undefined || value === "") {return 0n;}
  return BigInt(String(value));
};

const USER_CHARGED = "SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq DESC LIMIT 1";
const USER_SETTLED = "SELECT COALESCE(SUM(cost_micro_credits), 0) AS settled FROM ai_usage WHERE user_id = $1 AND status = 'SETTLED'";
// Project and Code runs reserve in their own tables because credit_reservations.job_id references ai_jobs.
const USER_RESERVED = "SELECT (SELECT COALESCE(SUM(amount_micro), 0) FROM credit_reservations WHERE user_id = $1 AND status = 'RESERVED') + (SELECT COALESCE(SUM(amount_micro), 0) FROM project_run_credits WHERE user_id = $1 AND status = 'RESERVED') + (SELECT COALESCE(SUM(amount_micro), 0) FROM code_run_credits WHERE user_id = $1 AND status = 'RESERVED') AS reserved";
// A sum, not the latest balance_after: two company rows written at once would each miss the other's amount.
const COMPANY_CHARGED = "SELECT COALESCE(SUM(amount_micro_credits), 0) AS balance_after FROM billing_ledger WHERE company_id = $1 AND user_id IS NULL";
const COMPANY_SETTLED = "SELECT COALESCE(SUM(cost_micro_credits), 0) AS settled FROM ai_usage WHERE status = 'SETTLED' AND user_id IN (SELECT user_id FROM company_members WHERE company_id = $1)";
const COMPANY_RESERVED = "SELECT COALESCE(SUM(amount_micro), 0) AS reserved FROM credit_reservations WHERE company_id = $1 AND status = 'RESERVED'";

export const reservedMicro = async (tx: Query, userId: string, companyId?: string): Promise<bigint> => {
  const row = await one(tx, companyId ? COMPANY_RESERVED : USER_RESERVED, [companyId ?? userId]);
  return asBig(row?.reserved);
};

const settledMicro = async (tx: Query, sql: string, owner: string): Promise<bigint> => {
  try {
    const row = await one(tx, sql, [owner]);
    return asBig(row?.settled);
  } catch (error) {
    if (isMissingRelation(error)) {return 0n;}
    throw error;
  }
};

export const availableMicro = async (tx: Query, userId: string, companyId?: string): Promise<bigint> => {
  const owner = companyId ?? userId;
  const charged = await one(tx, companyId ? COMPANY_CHARGED : USER_CHARGED, [owner]);
  const settled = await settledMicro(tx, companyId ? COMPANY_SETTLED : USER_SETTLED, owner);
  const reserved = await reservedMicro(tx, userId, companyId);
  return asBig(charged?.balance_after) - settled - reserved;
};

/** availableMicro for a page, outside a transaction. Inside one, the single connection would only queue the three, so everything that holds or takes credits keeps availableMicro. */
export const balanceAtOnce = async (q: Query, userId: string): Promise<{ available: bigint; reserved: bigint }> => {
  const [charged, settled, reserved] = await Promise.all([
    one(q, USER_CHARGED, [userId]),
    settledMicro(q, USER_SETTLED, userId),
    reservedMicro(q, userId),
  ]);
  return { available: asBig(charged?.balance_after) - settled - reserved, reserved };
};

/** The amount to hold: `amount`, or all that is left when that is at least `least`. Throws 402 below it. */
export const reserveCredits = async (
  tx: Query,
  input: { userId: string; companyId?: string; amount: bigint; least?: bigint; now?: Date },
): Promise<bigint> => {
  if (input.amount <= 0n) {return input.amount;}
  const least = input.least ?? input.amount;
  const available = await availableMicro(tx, input.userId, input.companyId);
  if (available >= input.amount) {return input.amount;}
  if (available < least) {
    // Enough once the running turns end: the user only has to wait, not to buy.
    const running = available + await reservedMicro(tx, input.userId, input.companyId) >= least;
    const resetAt = await readRefillDay(tx, input.now ?? new Date(), input.userId, input.companyId);
    const reason = running ? "RUNNING_TURNS" : "BALANCE";
    throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits", resetAt === undefined ? { reason } : { reason, resetAt });
  }
  return available;
};
