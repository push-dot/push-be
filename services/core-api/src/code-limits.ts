import { botTopups, readTopups } from "./billing/credits.ts";
import { ownKeysAvailable } from "./code-keys.ts";
import { runCreditsFor } from "./credit-multiplier.ts";
import { query } from "./db.ts";
import type { Query, Row } from "./db.ts";
import { data } from "./http.ts";
import { asJsonObject } from "./json.ts";
import { balanceAtOnce } from "./jobs/credits.ts";
import { ts } from "./page.ts";
import { codeEnabled } from "./switches.ts";
import type { CoreEnv, Ctx } from "./types.ts";

/**
 * How much Code a plan may use in 5 hours and in a week. A window starts with a run; the first run after its end starts the
 * next one. The limit is looked at before a run only: a run that is going is never stopped, and what it uses above the limit
 * counts. Purchased credits go on after it.
 */
type CodeLimit = "FIVE_HOURS" | "WEEK";
type Limits = { [key in CodeLimit]?: number };

const HOUR_MS = 3_600_000;
const LENGTH_MS = { FIVE_HOURS: 5 * HOUR_MS, WEEK: 7 * 24 * HOUR_MS } as const;
const COLUMN = { FIVE_HOURS: "five_hours_from", WEEK: "week_from" } as const;
const ALL: ReadonlyArray<CodeLimit> = ["FIVE_HOURS", "WEEK"];
/** What the apps show as one credit. */
const CREDIT_MICRO = 6000n;

/** Whose key pays the model: ours or the user's own. Each has limits and windows of its own. */
export type KeyOwner = "PUSH" | "OWN";
/** In shown credits. CODE_LIMITS (same shape, as JSON) replaces it without a new build. An own-key run only costs container time. */
const DEFAULT_LIMITS = JSON.stringify({
  PUSH: { PRO: { FIVE_HOURS: 500, WEEK: 1500 }, ULTRA: { WEEK: 6000 } },
  OWN: { PRO: { FIVE_HOURS: 25, WEEK: 430 }, ULTRA: { WEEK: 1230 } },
});

/** The most credits a run that is going counts with in the limits, not its whole hold: a normal run takes less. CODE_RUNNING_CREDITS replaces it. */
const RUNNING_CREDITS = 100;
const runningMicro = (raw: string | undefined): bigint => BigInt(raw && /^[1-9]\d{0,5}$/.test(raw) ? raw : RUNNING_CREDITS) * CREDIT_MICRO;

const parsed = (text: string, owner: KeyOwner): ReturnType<typeof asJsonObject> | null => {
  try {
    const plans = asJsonObject(asJsonObject(JSON.parse(text))[owner]);
    const numbers = ["PRO", "ULTRA"].flatMap((plan) => Object.entries(asJsonObject(plans[plan])));
    const good = numbers.length > 0 && numbers.every(([name, value]) => (name === "FIVE_HOURS" || name === "WEEK") && Number.isSafeInteger(value) && Number(value) > 0);
    return good ? plans : null;
  } catch {
    return null;
  }
};

const limitsOf = (env: CoreEnv, owner: KeyOwner, plan: string): Limits => {
  const set = env.CODE_LIMITS ? parsed(env.CODE_LIMITS, owner) : null;
  if (env.CODE_LIMITS && !set) {console.error(`CODE_LIMITS is not valid for ${owner}, the limits in the code are used`);}
  const limits = asJsonObject((set ?? parsed(DEFAULT_LIMITS, owner))?.[plan.toUpperCase()]);
  return Object.fromEntries(ALL.flatMap((name) => limits[name] ? [[name, Number(limits[name])]] : []));
};

interface Cost { used: bigint; held: bigint }
interface Window { limit: CodeLimit; micro: bigint; from: Date | null; endsAt: Date | null; used: bigint; held: bigint }
/** What the apps call the two. */
export const KEY_SOURCE = { PUSH: "CREDITS", OWN: "OWN_KEY" } as const;
interface Blocked { limit: CodeLimit; reason: "USED" | "RUNNING"; opensAt: string | null }
export interface CodeUse {
  windows: Array<Window>;
  /** The windows a run that starts now counts in. */
  from: { [key in CodeLimit]: Date };
  blocked: Blocked | null;
}

// Every run of a live window started in the last 7 days. A released run never ran, and one that cost nothing does not count.
const RUNS = `SELECT status, amount_micro, settled_micro, ended_at, table_micro, container_micro, charge_rule, five_hours_from, week_from
  FROM code_run_credits WHERE user_id = $1 AND created_at > $2 AND (own_key IS NOT NULL) = $3 AND NOT from_purchased AND week_from IS NOT NULL
    AND (status = 'RESERVED' OR (status = 'SETTLED' AND settled_micro > 0))`;

const big = (value: unknown): bigint => BigInt(String(value ?? 0));

/** An ended run counts with its known cost until it is charged, one that is going with its hold, up to `most`. */
const costOf = (row: Row, most: bigint): Cost => {
  if (row.status === "SETTLED") {return { used: big(row.settled_micro), held: 0n };}
  const hold = big(row.amount_micro);
  if (!row.ended_at || big(row.table_micro) === 0n) {return { used: 0n, held: hold < most ? hold : most };}
  const cost = runCreditsFor({ model: big(row.table_micro), container: big(row.container_micro) }, Number(row.charge_rule));
  return { used: cost < hold ? cost : hold, held: 0n };
};

const startOf = (rows: Array<Row>, limit: CodeLimit, now: Date): Date | null => {
  const latest = Math.max(0, ...rows.map((row) => new Date(String(row[COLUMN[limit]])).getTime()));
  return latest + LENGTH_MS[limit] > now.getTime() ? new Date(latest) : null;
};

const windowOf = (rows: Array<Row>, limit: CodeLimit, credits: number, running: bigint, now: Date): Window => {
  const from = startOf(rows, limit, now);
  const costs = rows.flatMap((row) => (new Date(String(row[COLUMN[limit]])).getTime() === from?.getTime() ? [costOf(row, running)] : []));
  return {
    limit, micro: BigInt(credits) * CREDIT_MICRO, from, endsAt: from && new Date(from.getTime() + LENGTH_MS[limit]),
    used: costs.reduce((sum, cost) => sum + cost.used, 0n), held: costs.reduce((sum, cost) => sum + cost.held, 0n),
  };
};

const blockedBy = (windows: Array<Window>, owner: KeyOwner): Blocked | null => {
  // Both used up: the one that opens later is the one the user waits for.
  const full = windows.filter((one) => one.used >= one.micro)
    .reduce<Window | null>((last, one) => (last && Number(last.endsAt) >= Number(one.endsAt) ? last : one), null);
  if (full) {return { limit: full.limit, reason: "USED", opensAt: ts(full.endsAt) };}
  // A hold is much of the small limit of own-key runs, so only what was used counts: a run may start while anything is left.
  if (owner === "OWN") {return null;}
  const busy = windows.find((one) => one.used + one.held >= one.micro);
  return busy ? { limit: busy.limit, reason: "RUNNING", opensAt: null } : null;
};

/** Before a run starts, the caller holds the user row lock: two runs at the same moment must not both see room. */
export const codeUse = async (q: Query, env: CoreEnv, userId: string, plan: string, now: Date, owner: KeyOwner = "PUSH"): Promise<CodeUse> => {
  const { rows } = await query(q, RUNS, [userId, new Date(now.getTime() - LENGTH_MS.WEEK).toISOString(), owner === "OWN"]);
  const limits = limitsOf(env, owner, plan);
  const windows = ALL.flatMap((limit) => {
    const credits = limits[limit];
    return credits ? [windowOf(rows, limit, credits, runningMicro(env.CODE_RUNNING_CREDITS), now)] : [];
  });
  return {
    windows, blocked: blockedBy(windows, owner),
    from: { FIVE_HOURS: startOf(rows, "FIVE_HOURS", now) ?? now, WEEK: startOf(rows, "WEEK", now) ?? now },
  };
};

/** Purchased credits a user has left. */
export const purchasedLeft = async (q: Query, env: CoreEnv, userId: string, available: bigint): Promise<bigint> =>
  (await botTopups(q, userId, env.IAP_BOT_PRODUCT_TOPUP, available)).reduce((sum, item) => sum + item.left, 0n);

/** GET /api/v1/me/code-limits. `blocked` is what a run that starts now would be refused with; ownKey is the same for runs on the user's own key; codeEnabled is whether a Code session can be opened, on any plan. */
export const getCodeLimits = async (ctx: Ctx): Promise<Response> => {
  const q = ctx.deps.query;
  const usedBy = (owner: KeyOwner) => codeUse(q, ctx.env, ctx.user.id, ctx.user.plan || "FREE", ctx.now, owner);
  const [{ available }, topups, push, own] = await Promise.all([
    balanceAtOnce(q, ctx.user.id),
    readTopups(q, ctx.user.id, ctx.env.IAP_BOT_PRODUCT_TOPUP),
    usedBy("PUSH"),
    ownKeysAvailable(ctx) ? usedBy("OWN") : null,
  ]);
  const purchased = topups(available).reduce((sum, item) => sum + item.left, 0n);
  const shown = (owner: KeyOwner, { windows, blocked }: CodeUse) => ({
    limits: windows.map(({ limit, micro, endsAt, used }) => ({
      limit, usedPercent: used >= micro ? 100 : Number((used * 100n) / micro), endsAt: ts(endsAt),
    })),
    blocked: !blocked || (blocked.reason === "USED" && purchased > 0n) ? null : { ...blocked, keySource: KEY_SOURCE[owner] },
  });
  return data(200, {
    ...shown("PUSH", push),
    purchasedMicroCredits: Number(purchased),
    ownKey: own ? shown("OWN", own) : null,
    codeEnabled: codeEnabled(ctx),
  }, ctx.rid);
};
