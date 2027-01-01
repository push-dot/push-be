import type { Query, QueryResult } from "../db.ts";
import { one } from "../db.ts";

export const DISPLAY_MICRO = 6000;

const PERSONAL = new Map([
  ["FREE", 1_800_000],
  ["PRO", 27_000_000],
  ["ULTRA", 108_000_000],
]);

const EMPLOYER = new Map([
  ["BASIC", 18_000_000],
  ["PRO", 90_000_000],
  ["ULTRA", 180_000_000],
]);

export const grantMicro = (audience: "PERSONAL" | "EMPLOYER", plan: string): number => {
  const table = audience === "EMPLOYER" ? EMPLOYER : PERSONAL;
  return table.get(plan) ?? 0;
};

/** Credits per store credit pack, by product id. The apps, the store pages and the privacy policy show these amounts: change them together. */
export const TOPUP_CREDITS: ReadonlyMap<string, number> = new Map([
  ["push.credits.topup", 1500],
  ["push.bot.credits.topup", 1500],
]);

/** Throws for a product without an amount, so a purchase never grants a guessed one. */
export const topupMicro = (productId: string): number => {
  const credits = TOPUP_CREDITS.get(productId);
  if (credits === undefined) {throw new Error(`no credit amount for the store product "${productId}"`);}
  return credits * DISPLAY_MICRO;
};

// Every ledger write runs in a transaction that takes its owner's row lock first: writes of one owner commit one at a time, so
// each reads the balance the last one left, and `seq` (0044) numbers them in commit order. NO KEY UPDATE, not UPDATE: it must
// not block the FK KEY SHARE locks of ai_jobs and credit_reservations inserts (#239). A transaction locks one owner only.
// Bounds a transaction that takes the owner row lock, which a Stripe webhook holds across its Stripe calls (10 s each). A webhook
// waits up to 15 s, past one slow Stripe call of the holder, then fails and Stripe retries it; a user request waits 3 s and then
// gives up instead of hanging a chat send. statement_timeout stays above lock_timeout, or it would cut the lock wait first (57014).
export const boundTransaction = (q: Query, lockTimeout: "3s" | "15s"): Promise<QueryResult> => q(
  "SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true), set_config('idle_in_transaction_session_timeout', '30s', true)",
  [lockTimeout, lockTimeout === "15s" ? "20s" : "10s"]);

export const lockOwner = (q: Query, audience: "PERSONAL" | "EMPLOYER", ownerId: string): ReturnType<typeof one> =>
  one(q, audience === "EMPLOYER" ? "SELECT id FROM companies WHERE id = $1 FOR NO KEY UPDATE" : "SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE", [ownerId]);

const USER_GRANT = "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) SELECT $1, $2, 'PURCHASE', $3, COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $2 ORDER BY seq DESC LIMIT 1), 0) + $3, $4, $5 ON CONFLICT (user_id, type, reference_id) DO NOTHING";
const COMPANY_INSERT = "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id, created_at) SELECT $1, NULL, c.id, 'PURCHASE', $3::bigint, (SELECT COALESCE(SUM(amount_micro_credits), 0)::bigint FROM billing_ledger WHERE company_id = c.id AND user_id IS NULL) + $3::bigint, $4, $5 FROM ";
const COMPANY_CONFLICT = " ON CONFLICT (company_id, type, reference_id) WHERE company_id IS NOT NULL DO NOTHING";
// Callers hold the company row lock (lockOwner), so a webhook switching the company to a Stripe period has committed before this
// reads credit_period_start; FOR SHARE adds no wait under that lock. A legacy `monthly:YYYY-MM` row (one row of the whole plan
// amount) already covers every tier up to its amount.
const MONTH_STEP = COMPANY_INSERT + "(SELECT id FROM companies WHERE id = $2 AND credit_period_start IS NULL FOR SHARE) c WHERE NOT EXISTS (SELECT 1 FROM billing_ledger WHERE company_id = $2 AND user_id IS NULL AND type = 'PURCHASE' AND reference_id = $6 AND amount_micro_credits >= $7::bigint)" + COMPANY_CONFLICT;
const PERIOD_STEP = COMPANY_INSERT + "(SELECT $2::uuid AS id) c" + COMPANY_CONFLICT;
const COMPANY_GRANTS = "SELECT reference_id, amount_micro_credits FROM billing_ledger WHERE company_id = $1 AND user_id IS NULL AND type = 'PURCHASE' AND (reference_id = $2 OR reference_id LIKE $3)";

const EMPLOYER_TIERS = ["BASIC", "PRO", "ULTRA"];
const tiersUpTo = (plan: string): Array<string> => EMPLOYER_TIERS.slice(0, EMPLOYER_TIERS.indexOf(plan) + 1);
export const monthKey = (now: Date): string => "monthly:" + now.toISOString().slice(0, 7);

// A deleted account is purged after 30 days, so one deleted on the 1st can sign up again on the 31st of the same month.
// An account without a phone that is made on a 31st therefore starts with the credits of the next month.
const freeMonth = async (q: Query, userId: string, now: Date): Promise<string> => {
  if (now.getUTCDate() !== 31) {return monthKey(now);}
  const made = await one(q, "SELECT 1 AS made FROM users WHERE id = $1 AND phone IS NULL AND created_at >= $2::timestamptz",
    [userId, `${now.toISOString().slice(0, 10)}T00:00:00Z`]);
  return made ? monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))) : monthKey(now);
};

export const periodKey = (subscriptionId: string, start: Date): string => `period:${subscriptionId}:${Math.floor(start.getTime() / 1000)}`;

/**
 * Writes this month's plan credits once. Personal: one `monthly:YYYY-MM` row, or, while a live store subscription drives the
 * plan, its current period's credits (`grantStorePeriod`); ACTIVE store rows past `STORE_GRACE_MS` are retired to FREE first. Employer, only while the company has no
 * Stripe period (`companies.credit_period_start` is NULL): one row per tier up to the plan (`monthly:YYYY-MM:BASIC|PRO|ULTRA`),
 * each worth the gap to the tier below, so upgrades add only the difference whatever the order or concurrency of the calls.
 * Employer credits of a paid Stripe period come from `grantPeriod`. Call it under the owner row lock (`lockOwner`).
 */
export const ensureMonthlyGrant = async (
  q: Query,
  input: { audience: "PERSONAL" | "EMPLOYER"; plan: string | null; ownerId: string; now: Date },
): Promise<void> => {
  const plan = input.plan?.trim() || (input.audience === "PERSONAL" ? "FREE" : "");
  const amount = grantMicro(input.audience, plan);
  if (amount <= 0) {return;}
  const month = input.audience === "PERSONAL" ? await freeMonth(q, input.ownerId, input.now) : monthKey(input.now);
  if (input.audience === "PERSONAL") {
    const store = await currentStore(q, input.ownerId, input.now);
    if (store?.live === true) {
      await grantStorePeriod(q, {
        userId: input.ownerId, token: String(store.original_transaction_id), expiresAt: storeExpiry(store.expires_at),
        amount: grantMicro("PERSONAL", String(store.plan || "FREE")), now: input.now, fresh: false, sandbox: store.sandbox === true,
      });
      return;
    }
    const dropped = store ? await one(q, RETIRE_STALE_STORE, [input.ownerId, storeCutoff(input.now)]) : null;
    await q(USER_GRANT, [crypto.randomUUID(), input.ownerId, dropped ? grantMicro("PERSONAL", String(dropped.plan)) : amount, month, input.now.toISOString()]);
    return;
  }
  let below = 0;
  for (const tier of tiersUpTo(plan)) {
    const total = EMPLOYER.get(tier) ?? 0;
    await q(MONTH_STEP, [crypto.randomUUID(), input.ownerId, total - below, month + ":" + tier, input.now.toISOString(), month, total]);
    below = total;
  }
};

const STORE_GRACE_MS = 16 * 86_400_000;

const CURRENT_STORE = "SELECT original_transaction_id, expires_at, (expires_at IS NULL OR expires_at > $2::timestamptz) AS live, platform, bundle_id, product_id, sandbox, (SELECT plan FROM users WHERE id = $1) AS plan FROM iap_subscriptions WHERE user_id = $1 AND status = 'ACTIVE' ORDER BY live DESC, expires_at DESC NULLS FIRST, (SELECT max(l.seq) FROM billing_ledger l WHERE l.user_id = $1 AND l.type = 'PURCHASE' AND (l.reference_id = iap_subscriptions.original_transaction_id OR l.reference_id LIKE 'period:' || iap_subscriptions.original_transaction_id || ':%' OR l.reference_id LIKE 'grace:' || iap_subscriptions.original_transaction_id || ':%')) DESC NULLS LAST LIMIT 1";
export const STRIPE_LAPSED = "(stripe_customer_id IS NULL OR period_ends_at IS NULL OR period_ends_at <= $2::timestamptz)";
const RETIRE_STALE_STORE = "WITH stale AS (UPDATE iap_subscriptions SET status = 'CANCELED' WHERE user_id = $1 AND status = 'ACTIVE' RETURNING plan_before, period_ends_before), kept AS (SELECT b.* FROM (SELECT 1) one LEFT JOIN (SELECT * FROM stale WHERE plan_before IS NOT NULL LIMIT 1) b ON true) UPDATE users SET plan = COALESCE(kept.plan_before, 'FREE'), subscription_status = CASE WHEN kept.plan_before IS NULL THEN 'CANCELED' ELSE 'NONE' END, period_ends_at = CASE WHEN kept.plan_before IS NULL THEN period_ends_at ELSE kept.period_ends_before END FROM kept WHERE id = $1 AND " + STRIPE_LAPSED + " RETURNING plan";
const TOKEN_GRANTED = "SELECT 1 FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE' AND (reference_id = $2 OR reference_id LIKE $3) LIMIT 1";
const STORE_COVERED = "SELECT 1 FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE' AND (reference_id = $2 OR reference_id = $8 OR (reference_id = $3 AND created_at >= $4::timestamptz AND created_at < $5::timestamptz) OR (reference_id = $6 AND amount_micro_credits > $7::bigint)) LIMIT 1";

export const storeCutoff = (now: Date): string => new Date(now.getTime() - STORE_GRACE_MS).toISOString();

export const currentStore = (q: Query, userId: string, now: Date): ReturnType<typeof one> =>
  one(q, CURRENT_STORE, [userId, storeCutoff(now)]);

export const storeExpiry = (value: unknown): string | null => {
  if (value === null || value === undefined || value === "") {return null;}
  return (value instanceof Date ? value : new Date(String(value))).toISOString();
};

const graceKey = (token: string, end: Date): string => `grace:${token}:${Math.floor(end.getTime() / 1000)}`;

const coverOf = (userId: string, token: string, expiresAt: string | null, receipt?: "grace" | "paid"): Array<unknown> => {
  const end = expiresAt ? new Date(expiresAt) : null;
  const from = end ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1)) : new Date(0);
  const to = end ? new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1)) : new Date(0);
  return [userId, end ? periodKey(token, end) : token, token, from.toISOString(), to.toISOString(), monthKey(from), grantMicro("PERSONAL", "FREE"),
    end && receipt !== "paid" ? graceKey(token, end) : null];
};

export const grantStorePeriod = async (
  q: Query,
  input: { userId: string; token: string; expiresAt: string | null; amount: number; now: Date; fresh: boolean; sandbox?: boolean; receipt?: "grace" | "paid" },
): Promise<void> => {
  const cover = coverOf(input.userId, input.token, input.expiresAt, input.receipt);
  if (!input.fresh && await one(q, STORE_COVERED, cover)) {return;}
  const repeat = input.sandbox === true && !input.fresh && await one(q, TOKEN_GRANTED, [input.userId, input.token, `period:${input.token}:%`]);
  await q(USER_GRANT, [crypto.randomUUID(), input.userId, repeat ? 0 : input.amount, input.receipt === "grace" && cover[7] ? cover[7] : cover[1], input.now.toISOString()]);
};

const USER_MONTH_GRANTED = "SELECT 1 FROM billing_ledger WHERE user_id = $1 AND type = 'PURCHASE' AND reference_id = $2";
// A company on Stripe periods gets no month grant; otherwise its plan's top tier row (written last) or a legacy whole-month row.
const COMPANY_MONTH_GRANTED = "SELECT 1 FROM companies WHERE id = $1 AND (credit_period_start IS NOT NULL OR EXISTS (SELECT 1 FROM billing_ledger WHERE company_id = $1 AND user_id IS NULL AND type = 'PURCHASE' AND (reference_id = $2 OR (reference_id = $3 AND amount_micro_credits >= $4::bigint))))";

/**
 * The day the plan credits come back, or nothing when nobody can name one. A live store subscription (`storeEnd`) pays at the
 * end of its period; once that has passed, only the renewal can tell. A company on a Stripe period is paid when an invoice
 * is, and one without a plan is granted nothing. Everyone else gets the next month's grant.
 */
export const refillDay = (now: Date, owner: { storeEnd?: string; company?: { plan: unknown; periodStart: unknown } }): string | undefined => {
  const { storeEnd, company } = owner;
  if (storeEnd !== undefined) {return Date.parse(storeEnd) > now.getTime() ? storeEnd : undefined;}
  if (company && (!EMPLOYER.has(String(company.plan)) || (company.periodStart !== null && company.periodStart !== undefined))) {return undefined;}
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
};

/** `refillDay` of an owner as stored, for a caller that has not read the rows yet. */
export const readRefillDay = async (q: Query, now: Date, userId: string, companyId?: string): Promise<string | undefined> => {
  if (companyId) {
    const row = await one(q, "SELECT plan, credit_period_start FROM companies WHERE id = $1", [companyId]);
    return refillDay(now, { company: { plan: row?.plan, periodStart: row?.credit_period_start } });
  }
  const store = await currentStore(q, userId, now);
  return refillDay(now, { storeEnd: (store?.live === true ? storeExpiry(store.expires_at) : null) ?? undefined });
};

/** True when `ensureMonthlyGrant` has nothing left to write this month. A lock-free read, so a caller can skip the owner lock. */
export const monthGranted = async (
  q: Query,
  input: { audience: "PERSONAL" | "EMPLOYER"; plan: string | null; ownerId: string; now: Date },
): Promise<boolean> => {
  const plan = input.plan?.trim() || (input.audience === "PERSONAL" ? "FREE" : "");
  const amount = grantMicro(input.audience, plan);
  if (amount <= 0) {return true;}
  const month = input.audience === "PERSONAL" ? await freeMonth(q, input.ownerId, input.now) : monthKey(input.now);
  if (input.audience === "PERSONAL") {
    const store = await currentStore(q, input.ownerId, input.now);
    if (store?.live === true) {
      const covered = await one(q, STORE_COVERED, coverOf(input.ownerId, String(store.original_transaction_id), storeExpiry(store.expires_at)));
      return covered !== null && covered !== undefined;
    }
    if (store) {return false;}
  }
  const row = input.audience === "PERSONAL"
    ? await one(q, USER_MONTH_GRANTED, [input.ownerId, month])
    : await one(q, COMPANY_MONTH_GRANTED, [input.ownerId, month + ":" + plan, month, amount]);
  return row !== null && row !== undefined;
};

/**
 * Writes the plan credits of one paid period (`period:<sub>:<start>:TIER`) once. Tiers within `carry` (what the replaced
 * period already granted) are 0-credit rows. Callers hold the company row lock of the webhook transaction.
 */
export const grantPeriod = async (
  q: Query,
  input: { companyId: string; subscriptionId: string; periodStart: Date; plan: string; carry: number; now: Date },
): Promise<void> => {
  const key = periodKey(input.subscriptionId, input.periodStart);
  let below = 0;
  for (const tier of tiersUpTo(input.plan)) {
    const total = EMPLOYER.get(tier) ?? 0;
    const amount = total <= input.carry ? 0 : total - Math.max(below, input.carry);
    await q(PERIOD_STEP, [crypto.randomUUID(), input.companyId, amount, key + ":" + tier, input.now.toISOString()]);
    below = total;
  }
};

const levelOf = (rows: Array<NonNullable<Awaited<ReturnType<typeof one>>>>, key: string): number => rows.reduce<number>((max, row) => {
  const ref = String(row.reference_id);
  const level = ref === key ? Number(row.amount_micro_credits) : EMPLOYER.get(ref.slice(key.length + 1)) ?? 0;
  return Math.max(max, level);
}, 0);

/** The highest plan amount `key` has granted (its top tier row, or a legacy whole-month row). */
export const keyLevel = async (q: Query, companyId: string, key: string): Promise<number> =>
  levelOf((await q(COMPANY_GRANTS, [companyId, key, key + ":%"])).rows, key);

// Bot top-ups this user bought (PURCHASE rows whose reference is the store transaction), newest first, and whether a REFUND row
// has already closed them. Purchased credits never expire.
const BOT_TOPUPS = "SELECT l.reference_id, l.amount_micro_credits, (SELECT -r.amount_micro_credits FROM billing_ledger r WHERE r.user_id = l.user_id AND r.type = 'REFUND' AND r.reference_id = l.reference_id) AS refunded, EXISTS (SELECT 1 FROM billing_ledger r WHERE r.user_id = l.user_id AND r.type = 'REFUND' AND r.reference_id = l.reference_id) AS closed FROM billing_ledger l JOIN iap_subscriptions s ON s.original_transaction_id = l.reference_id AND s.user_id = l.user_id WHERE l.user_id = $1 AND l.type = 'PURCHASE' AND s.product_id = $2 ORDER BY l.seq DESC";

export interface TopupLeft { reference: string; left: bigint; closed: boolean }
interface TopupRow { reference: string; amount: bigint; closed: boolean; refunded?: bigint }

// Code runs that took purchased credits past a limit while plan credits were left (code-limits.ts).
const CODE_FROM_TOPUPS = "SELECT COALESCE(SUM(CASE status WHEN 'SETTLED' THEN settled_micro ELSE amount_micro END), 0) AS taken FROM code_run_credits WHERE user_id = $1 AND from_purchased AND status <> 'RELEASED'";

/**
 * What is unspent of each open top-up. Plan credits are spent first, then top-ups oldest first, so the available balance covers
 * the newest top-ups first and the plan credits only with what is beyond them. A closed top-up has nothing left.
 * `taken` came out of the top-ups before the plan credits were used up: it leaves the oldest first.
 */
export const topupsLeft = (rows: Array<TopupRow>, available: bigint, taken = 0n): Array<TopupLeft> => {
  let owed = taken;
  const amounts = rows.map((row) => (row.closed ? row.amount - (row.refunded ?? row.amount) : row.amount));
  for (let index = amounts.length - 1; index >= 0; index -= 1) {
    const paid = owed < amounts[index] ? owed : amounts[index];
    owed -= paid;
    amounts[index] -= paid;
  }
  let pool = available > 0n ? available : 0n;
  return rows.map((row, index) => {
    const left = row.closed ? 0n : (pool < amounts[index] ? pool : amounts[index]);
    pool -= left;
    return { reference: row.reference, left, closed: row.closed };
  });
};

/** The reads of botTopups, for a caller that has no balance yet: what it returns splits one over the top-ups. */
export const readTopups = async (q: Query, userId: string, productId: string | undefined): Promise<(available: bigint) => Array<TopupLeft>> => {
  if (!productId) {return () => [];}
  const rows = (await q(BOT_TOPUPS, [userId, productId])).rows.map((row) => ({
    reference: String(row.reference_id),
    amount: BigInt(String(row.amount_micro_credits)),
    closed: row.closed === true,
    refunded: BigInt(String(row.refunded ?? 0)),
  }));
  if (rows.length === 0) {return () => [];}
  const taken = await one(q, CODE_FROM_TOPUPS, [userId]);
  return (available) => topupsLeft(rows, available, BigInt(String(taken?.taken ?? 0)));
};

export const botTopups = async (q: Query, userId: string, productId: string | undefined, available: bigint): Promise<Array<TopupLeft>> =>
  (await readTopups(q, userId, productId))(available);
