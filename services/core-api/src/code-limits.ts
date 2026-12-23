import { botTopups } from "./billing/credits.ts";
import { runCreditsFor } from "./credit-multiplier.ts";
import { query } from "./db.ts";
import type { Query, Row } from "./db.ts";
import { data } from "./http.ts";
import { asJsonObject } from "./json.ts";
import { availableMicro } from "./jobs/credits.ts";
import { ts } from "./page.ts";
import type { CoreEnv, Ctx } from "./types.ts";

/**
 * How much Code a plan may use in 5 hours and in a week. A window starts with a run; the first run after its end starts the
 * next one. The limit is looked at before a run only: a run that is going is never stopped, and what it uses above the limit
 * counts. Purchased credits go on after it.
 */
export type CodeLimit = "FIVE_HOURS" | "WEEK";
type Limits = { [key in CodeLimit]?: number };

const HOUR_MS = 3_600_000;
const LENGTH_MS = { FIVE_HOURS: 5 * HOUR_MS, WEEK: 7 * 24 * HOUR_MS } as const;
const COLUMN = { FIVE_HOURS: "five_hours_from", WEEK: "week_from" } as const;
const ALL: ReadonlyArray<CodeLimit> = ["FIVE_HOURS", "WEEK"];
/** What the apps show as one credit. */
const CREDIT_MICRO = 6000n;

/** In shown credits, by whose model key pays. CODE_LIMITS (same shape, as JSON) replaces it without a new build. */
const DEFAULT_LIMITS = JSON.stringify({ PUSH: { PRO: { FIVE_HOURS: 500, WEEK: 1500 }, ULTRA: { WEEK: 6000 } } });

const parsed = (text: string): ReturnType<typeof asJsonObject> | null => {
  try {
    const plans = asJsonObject(asJsonObject(JSON.parse(text)).PUSH);
    const numbers = ["PRO", "ULTRA"].flatMap((plan) => Object.entries(asJsonObject(plans[plan])));
    const good = numbers.length > 0 && numbers.every(([name, value]) => (name === "FIVE_HOURS" || name === "WEEK") && Number.isSafeInteger(value) && Number(value) > 0);
    return good ? plans : null;
  } catch {
    return null;
  }
};

const limitsOf = (env: CoreEnv, plan: string): Limits => {
  const own = env.CODE_LIMITS ? parsed(env.CODE_LIMITS) : null;
  if (env.CODE_LIMITS && !own) {console.error("CODE_LIMITS is not valid, the limits in the code are used");}
  const limits = asJsonObject((own ?? parsed(DEFAULT_LIMITS))?.[plan.toUpperCase()]);
  return Object.fromEntries(ALL.flatMap((name) => limits[name] ? [[name, Number(limits[name])]] : []));
};

interface Cost { used: bigint; held: bigint }
interface Window { limit: CodeLimit; micro: bigint; from: Date | null; endsAt: Date | null; used: bigint; held: bigint }
export interface Blocked { limit: CodeLimit; reason: "USED" | "RUNNING"; opensAt: string | null }
export interface CodeUse {
  windows: Array<Window>;
  /** The windows a run that starts now counts in. */
  from: { [key in CodeLimit]: Date };
  blocked: Blocked | null;
}

// Every run of a live window started in the last 7 days. A released run never ran, and one that cost nothing does not count.
const RUNS = `SELECT status, amount_micro, settled_micro, ended_at, table_micro, container_micro, charge_rule, five_hours_from, week_from
  FROM code_run_credits WHERE user_id = $1 AND created_at > $2 AND NOT from_purchased AND week_from IS NOT NULL
    AND (status = 'RESERVED' OR (status = 'SETTLED' AND settled_micro > 0))`;

const big = (value: unknown): bigint => BigInt(String(value ?? 0));

/** An ended run counts with its known cost until it is charged, one that is going with its hold. */
const costOf = (row: Row): Cost => {
  if (row.status === "SETTLED") {return { used: big(row.settled_micro), held: 0n };}
  const hold = big(row.amount_micro);
  if (!row.ended_at || big(row.table_micro) === 0n) {return { used: 0n, held: hold };}
  const cost = runCreditsFor({ model: big(row.table_micro), container: big(row.container_micro) }, Number(row.charge_rule));
  return { used: cost < hold ? cost : hold, held: 0n };
};

const startOf = (rows: Array<Row>, limit: CodeLimit, now: Date): Date | null => {
  const latest = Math.max(0, ...rows.map((row) => new Date(String(row[COLUMN[limit]])).getTime()));
  return latest + LENGTH_MS[limit] > now.getTime() ? new Date(latest) : null;
};

const windowOf = (rows: Array<Row>, limit: CodeLimit, credits: number, now: Date): Window => {
  const from = startOf(rows, limit, now);
  const costs = rows.flatMap((row) => (new Date(String(row[COLUMN[limit]])).getTime() === from?.getTime() ? [costOf(row)] : []));
  return {
    limit, micro: BigInt(credits) * CREDIT_MICRO, from, endsAt: from && new Date(from.getTime() + LENGTH_MS[limit]),
    used: costs.reduce((sum, cost) => sum + cost.used, 0n), held: costs.reduce((sum, cost) => sum + cost.held, 0n),
  };
};

const blockedBy = (windows: Array<Window>): Blocked | null => {
  // Both used up: the one that opens later is the one the user waits for.
  const full = windows.filter((one) => one.used >= one.micro)
    .reduce<Window | null>((last, one) => (last && Number(last.endsAt) >= Number(one.endsAt) ? last : one), null);
  if (full) {return { limit: full.limit, reason: "USED", opensAt: ts(full.endsAt) };}
  const busy = windows.find((one) => one.used + one.held >= one.micro);
  return busy ? { limit: busy.limit, reason: "RUNNING", opensAt: null } : null;
};

/** Before a run starts, the caller holds the user row lock: two runs at the same moment must not both see room. */
export const codeUse = async (q: Query, env: CoreEnv, userId: string, plan: string, now: Date): Promise<CodeUse> => {
  const { rows } = await query(q, RUNS, [userId, new Date(now.getTime() - LENGTH_MS.WEEK).toISOString()]);
  const limits = limitsOf(env, plan);
  const windows = ALL.flatMap((limit) => {
    const credits = limits[limit];
    return credits ? [windowOf(rows, limit, credits, now)] : [];
  });
  return {
    windows, blocked: blockedBy(windows),
    from: { FIVE_HOURS: startOf(rows, "FIVE_HOURS", now) ?? now, WEEK: startOf(rows, "WEEK", now) ?? now },
  };
};

/** Purchased credits a user has left. */
export const purchasedLeft = async (q: Query, env: CoreEnv, userId: string, available: bigint): Promise<bigint> =>
  (await botTopups(q, userId, env.IAP_BOT_PRODUCT_TOPUP, available)).reduce((sum, item) => sum + item.left, 0n);

/** GET /api/v1/me/code-limits. `blocked` is what a run that starts now would be refused with. */
export const getCodeLimits = async (ctx: Ctx): Promise<Response> => {
  const q = ctx.deps.query;
  const { windows, blocked } = await codeUse(q, ctx.env, ctx.user.id, ctx.user.plan || "FREE", ctx.now);
  const purchased = await purchasedLeft(q, ctx.env, ctx.user.id, await availableMicro(q, ctx.user.id));
  return data(200, {
    limits: windows.map(({ limit, micro, endsAt, used }) => ({
      limit, usedPercent: used >= micro ? 100 : Number((used * 100n) / micro), endsAt: ts(endsAt),
    })),
    purchasedMicroCredits: Number(purchased),
    blocked: blocked?.reason === "USED" && purchased > 0n ? null : blocked,
  }, ctx.rid);
};
