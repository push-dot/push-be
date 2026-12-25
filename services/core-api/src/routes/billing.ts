import { DISPLAY_MICRO, STRIPE_LAPSED, botTopups, boundTransaction, currentStore, ensureMonthlyGrant, grantMicro, grantStorePeriod, lockOwner, monthGranted, refillDay, storeCutoff, storeExpiry, topupMicro } from "../billing/credits.ts";
import { availableMicro, reservedMicro } from "../jobs/credits.ts";
import { createStoreReceipts, googlePlayPubsub } from '../billing/stores.ts';
import { recordOpsAlert } from "./routine-outcomes.ts";
import type { StoreReceipts } from '../billing/stores.ts';
import { isLockTimeout, isMissingRelation, one, query } from '../db.ts';
import type { Query, Transaction } from '../db.ts';
import { HttpError, data, pageBody, withTrace } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { CoreEnv, Ctx } from "../types.ts";
import { allow } from "../ratelimit.ts";
import { readObject } from "./recruiting-shared.ts";
import { TOSS_PRICES } from "../billing/toss.ts";

export const EMPLOYER_PLANS = new Set(["BASIC", "PRO", "ULTRA"]);
export const PACK_MICRO = 1500 * DISPLAY_MICRO;
export const MAX_PACKS = 20;
const utcMonth = (now: Date) => {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  return { monthStart, monthEnd };
};

// The key is left out when there is no day, because pyJson writes undefined as null.
const creditsRefill = (day: string | undefined): { creditsRefillAt?: string } => (day === undefined ? {} : { creditsRefillAt: day });

const monthlyMicro = (audience: "PERSONAL" | "EMPLOYER", plan: string | null): number => {
  const named = plan?.trim() ?? "";
  if (audience === "PERSONAL" && named === "") {return grantMicro("PERSONAL", "FREE");}
  return grantMicro(audience, named);
};

// Usage written off (WRITE_OFF rows) was never charged, so the month's spend leaves it out.
// A write-off booked in the month after its usage would turn that month negative; spend is display only, so floor it at 0.
const EMPLOYER_SPEND = "SELECT GREATEST(COALESCE((SELECT SUM(ai_usage.cost_micro_credits) FROM ai_usage WHERE status = 'SETTLED' AND created_at >= $1 AND created_at < $2 AND user_id IN (SELECT user_id FROM company_members WHERE company_id = $3)), 0) - COALESCE((SELECT SUM(amount_micro_credits) FROM billing_ledger WHERE company_id = $3 AND type = 'WRITE_OFF' AND created_at >= $1 AND created_at < $2), 0), 0) AS spent";
const PERSONAL_SPEND = "SELECT GREATEST(COALESCE((SELECT SUM(ai_usage.cost_micro_credits) FROM ai_usage WHERE status = 'SETTLED' AND created_at >= $1 AND created_at < $2 AND user_id = $3), 0) - COALESCE((SELECT SUM(amount_micro_credits) FROM billing_ledger WHERE user_id = $3 AND type = 'WRITE_OFF' AND created_at >= $1 AND created_at < $2), 0), 0) AS spent";

const spentInMonth = async (ctx: Ctx, sql: string, params: Array<unknown>): Promise<number> => {
  try {
    const row = await one(ctx.deps.query, sql, params);
    return Number(row?.spent ?? 0);
  } catch (error) {
    if (isMissingRelation(error)) {return 0;}
    throw error;
  }
};

// A usage row belongs to the Bot whose thread its job ran in. Usage outside a Bot thread (fit, documents) has no Bot and is left out.
// Bot chats always run as queue jobs, so job_id is the link; messages has no operation_id index to follow the older one.
const USAGE_BY_BOT = `SELECT b.id, b.display_name, SUM(u.cost_micro_credits)::float8 AS used
  FROM ai_usage u
  JOIN ai_jobs j ON j.id = u.job_id
  JOIN conversations c ON c.id = j.conversation_id
  JOIN bots b ON b.id = c.bot_id AND b.user_id = $3 AND b.deleted_at IS NULL
  WHERE u.user_id = $3 AND u.status = 'SETTLED' AND u.created_at >= $1 AND u.created_at < $2
  GROUP BY b.id, b.display_name
  HAVING SUM(u.cost_micro_credits) > 0
  ORDER BY used DESC, b.display_name, b.id`;

const usageByBot = async (ctx: Ctx, monthStart: string, monthEnd: string): Promise<Array<{ id: string; name: string; usedMicroCredits: number }>> => {
  const rows = await query(ctx.deps.query, USAGE_BY_BOT, [monthStart, monthEnd, ctx.user.id]);
  return rows.rows.map((row) => ({ id: String(row.id), name: String(row.display_name), usedMicroCredits: Number(row.used) }));
};

export const employerPlanOf = (value: unknown): "BASIC" | "PRO" | "ULTRA" | null => {
  const plan = (value === null || value === undefined) ? "" : String(value);
  if (plan === "BASIC" || plan === "PRO" || plan === "ULTRA") {return plan;}
  return null;
};

const userLedger = async (ctx: Ctx, userId: string, amount: number, referenceId: string, type = "PURCHASE"): Promise<void> => {
  await query(ctx.deps.query,
    "INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) SELECT $1, $2, $6::text, $3, COALESCE((SELECT balance_after FROM billing_ledger WHERE user_id = $2 ORDER BY seq DESC LIMIT 1), 0) + $3, $4, $5 ON CONFLICT (user_id, type, reference_id) DO NOTHING",
    [crypto.randomUUID(), userId, amount, referenceId, ctx.now.toISOString(), type]);
};

export type Payment = { description: string | null; amountUsdCents: number | null; receiptUrl: string | null; amountKrw?: number | null };

export const companyLedger = async (ctx: Ctx, companyId: string, amount: number, referenceId: string, payment: Payment, type = "PURCHASE"): Promise<void> => {
  await query(ctx.deps.query,
    "INSERT INTO billing_ledger (id, user_id, company_id, type, amount_micro_credits, balance_after, reference_id, created_at, description, amount_usd_cents, receipt_url, amount_krw) SELECT $1, NULL, $2, $9::text, $3::bigint, (SELECT COALESCE(SUM(amount_micro_credits), 0)::bigint FROM billing_ledger WHERE company_id = $2 AND user_id IS NULL) + $3::bigint, $4, $5, $6::text, $7::integer, $8::text, $10::integer ON CONFLICT (company_id, type, reference_id) WHERE company_id IS NOT NULL DO NOTHING",
    [crypto.randomUUID(), companyId, amount, referenceId, ctx.now.toISOString(), payment.description, payment.amountUsdCents, payment.receiptUrl, type, payment.amountKrw ?? null]);
};

export const PLAN_LABEL = { BASIC: "Basic", PRO: "Pro", ULTRA: "Ultra" } as const;
export const planDescription = (plan: "BASIC" | "PRO" | "ULTRA"): string => PLAN_LABEL[plan] + " 월 구독";
export const TOPUP_DESCRIPTION = "크레딧 구매";
const TOPUP_REFUND_DESCRIPTION = "크레딧 구매 환불";

// A refunded top-up takes its credits back, at most what is still unspent, so the balance stops at 0 (D18).
// The REFUND row's reference is the purchase's, so a repeated refund notice writes nothing.
const takeBack = async (ctx: Ctx, owner: { userId: string } | { companyId: string }, micro: number, referenceId: string): Promise<void> => {
  const companyId = "companyId" in owner ? owner.companyId : undefined;
  const userId = "userId" in owner ? owner.userId : "";
  const left = await availableMicro(ctx.deps.query, userId, companyId);
  let deduct: bigint;
  if (left <= 0n) {deduct = 0n;}
  else if (left < BigInt(micro)) {deduct = left;}
  else {deduct = BigInt(micro);}
  const amount = -Number(deduct);
  if (companyId) {
    await companyLedger(ctx, companyId, amount, referenceId, { description: TOPUP_REFUND_DESCRIPTION, amountUsdCents: null, receiptUrl: null }, "REFUND");
  }
  else {await userLedger(ctx, userId, amount, referenceId, "REFUND");}
};

// Takes back what is unspent of one refunded bot top-up (REFUND row, referenceId the purchase's); plan credits are spent first.
// The caller holds the user row lock. A refunded top-up writes nothing more.
const refundTopup = async (ctx: Ctx, userId: string, referenceId: string): Promise<void> => {
  const available = await availableMicro(ctx.deps.query, userId);
  const topup = (await botTopups(ctx.deps.query, userId, ctx.env.IAP_BOT_PRODUCT_TOPUP, available)).find((item) => item.reference === referenceId);
  if (!topup || topup.closed) {return;}
  await userLedger(ctx, userId, -Number(topup.left), referenceId, "REFUND");
};

// Most reads find the month already granted and skip the owner lock, so they never wait on a webhook.
const grantMonthly = async (ctx: Ctx, audience: "PERSONAL" | "EMPLOYER", plan: string | null, ownerId: string): Promise<void> => {
  if (!plan || await monthGranted(ctx.deps.query, { audience, plan, ownerId, now: ctx.now })) {return;}
  try {
    await inTransactionOf(ctx)(async (q) => {
      await boundTransaction(q, "3s");
      await lockOwner(q, audience, ownerId);
      await ensureMonthlyGrant(q, { audience, plan, ownerId, now: ctx.now });
    });
  } catch (error) {
    // A webhook holds the owner row: show the balance now, the month's grant lands on the next read or enqueue.
    if (!isLockTimeout(error)) {throw error;}
  }
};

// In-memory test fakes have no transactions.
export const inTransactionOf = (ctx: Ctx): Transaction => ctx.deps.transaction ?? ((work) => work(ctx.deps.query));

// Same switch as the payment gate in handler.ts: apps hide buy buttons while it is off, since a store charges before verify.
const paymentsEnabled = (ctx: Ctx): boolean => ctx.env.PAYMENTS_ENABLED === "1";

type TossStatus = { plan: unknown; period_end: unknown; next_charge_at: unknown; canceled_at: unknown; failures: unknown };

const tossStatus = async (ctx: Ctx, companyId: string): Promise<TossStatus | null> => {
  try {
    const row = await one(ctx.deps.query, "SELECT plan, period_end, next_charge_at, canceled_at, failures FROM toss_billing WHERE company_id = $1", [companyId]);
    return row && { plan: row.plan, period_end: row.period_end, next_charge_at: row.next_charge_at, canceled_at: row.canceled_at, failures: row.failures };
  } catch (error) {
    if (isMissingRelation(error)) {return null;}
    throw error;
  }
};

const STORE_REFRESH_MINUTES = 360;
const STORE_REFRESH_MS = 2500;

const within = <T>(work: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error("store timeout")); }, ms); });
  work.catch(() => undefined);
  return Promise.race([work, late]).finally(() => { clearTimeout(timer); });
};

const refreshStore = async (ctx: Ctx): Promise<string | undefined> => {
  const store = await currentStore(ctx.deps.query, ctx.user.id, ctx.now);
  const expiry = store?.live === true ? storeExpiry(store.expires_at) : null;
  if (!store || !expiry) {return undefined;}
  if (Date.parse(expiry) > ctx.now.getTime() || store.platform !== "GOOGLE_PLAY") {return expiry;}
  const token = String(store.original_transaction_id);
  if (!await allow(ctx.deps.query, "store-refresh", token, 1, ctx.now.getTime(), 1, STORE_REFRESH_MINUTES)) {return expiry;}
  try {
    const receipt = await within(storePort(ctx).verifyGoogle(token, String(store.product_id ?? ""), true, AbortSignal.timeout(STORE_REFRESH_MS)), STORE_REFRESH_MS);
    if (!receipt.expiresAt || Date.parse(receipt.expiresAt) <= ctx.now.getTime()) {return expiry;}
    await inTransactionOf(ctx)(async (q) => {
      await boundTransaction(q, "3s");
      await storeNote({ ...ctx, deps: { ...ctx.deps, query: q } }, "RENEWAL", token, receipt.productId, receipt.expiresAt, receipt.sandbox === true, receipt.grace === true, receipt.bundleId);
    });
    return storeExpiry((await currentStore(ctx.deps.query, ctx.user.id, ctx.now))?.expires_at) ?? expiry;
  } catch (error) {
    console.error(JSON.stringify({ billing: "store refresh failed", error: errorForLog(error) }));
    return expiry;
  }
};

export async function billingStatus(ctx: Ctx): Promise<Response> {
  if (ctx.user.accountType === "EMPLOYER") {
    if (!ctx.user.companyId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    const company = await one(ctx.deps.query, "SELECT plan, credit_period_start FROM companies WHERE id = $1", [ctx.user.companyId]);
    if (!company) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    const plan = employerPlanOf(company.plan);
    await grantMonthly(ctx, "EMPLOYER", plan, ctx.user.companyId);
    const { monthStart, monthEnd } = utcMonth(ctx.now);
    const [spentMicroCredits, available, reserved] = await Promise.all([
      spentInMonth(ctx, EMPLOYER_SPEND, [monthStart, monthEnd, ctx.user.companyId]),
      availableMicro(ctx.deps.query, ctx.user.id, ctx.user.companyId),
      reservedMicro(ctx.deps.query, ctx.user.id, ctx.user.companyId),
    ]);
    const toss = await tossStatus(ctx, ctx.user.companyId);
    const tossActive = (toss?.plan !== null && toss?.plan !== undefined) && (plan !== null && plan !== undefined);
    const tossRenewal = tossActive && (toss.next_charge_at !== null && toss.next_charge_at !== undefined) && (toss.canceled_at === null || toss.canceled_at === undefined);
    return data(200, {
      subscriptionStatus: plan ? (tossActive && Number(toss.failures) > 0 ? "PAST_DUE" : "ACTIVE") : "NONE",
      plan,
      periodEndsAt: tossActive ? ts(toss.period_end) : null,
      balanceMicroCredits: Number(available),
      reservedMicroCredits: Number(reserved),
      monthlyMicroCredits: monthlyMicro("EMPLOYER", plan),
      spentMicroCredits,
      audience: "EMPLOYER",
      source: plan ? (tossActive ? "TOSS" : "STRIPE") : null,
      provider: "toss",
      currency: "KRW",
      prices: TOSS_PRICES,
      renewsAt: tossRenewal ? ts(toss.next_charge_at) : null,
      canceled: tossActive && (toss.canceled_at !== null && toss.canceled_at !== undefined),
      paymentsEnabled: paymentsEnabled(ctx),
      ...creditsRefill(refillDay(ctx.now, { company: { plan, periodStart: company.credit_period_start } })),
    }, ctx.rid);
  }
  const plan = ctx.user.plan || null;
  const storeEnd = await refreshStore(ctx);
  await grantMonthly(ctx, "PERSONAL", plan, ctx.user.id);
  const { monthStart, monthEnd } = utcMonth(ctx.now);
  const [spentMicroCredits, available, reserved, store, byBot] = await Promise.all([
    spentInMonth(ctx, PERSONAL_SPEND, [monthStart, monthEnd, ctx.user.id]),
    availableMicro(ctx.deps.query, ctx.user.id),
    reservedMicro(ctx.deps.query, ctx.user.id),
    currentStore(ctx.deps.query, ctx.user.id, ctx.now),
    usageByBot(ctx, monthStart, monthEnd),
  ]);
  const topups = await botTopups(ctx.deps.query, ctx.user.id, ctx.env.IAP_BOT_PRODUCT_TOPUP, available);
  const platform = (store?.platform === null || store?.platform === undefined) ? "" : String(store.platform);
  const source = platform === "APP_STORE" || platform === "GOOGLE_PLAY"
    ? platform
    : ctx.user.subscriptionStatus === "ACTIVE" ? "STRIPE" : null;
  return data(200, {
    subscriptionStatus: ctx.user.subscriptionStatus || "NONE",
    plan,
    periodEndsAt: ts(ctx.user.periodEndsAt),
    balanceMicroCredits: Number(available),
    reservedMicroCredits: Number(reserved),
    monthlyMicroCredits: monthlyMicro("PERSONAL", plan),
    spentMicroCredits,
    usageByBot: byBot,
    topupMicroCredits: Number(topups.reduce((sum, item) => sum + item.left, 0n)),
    audience: "PERSONAL",
    source,
    sourceBundleId: (platform && store?.bundle_id) ? String(store.bundle_id) : null,
    paymentsEnabled: paymentsEnabled(ctx),
    ...creditsRefill(refillDay(ctx.now, { storeEnd })),
  }, ctx.rid);
}

type LedgerItem = {
  id: string; type: string; amountMicroCredits: number; balanceAfter: number; referenceId: string | null; createdAt: ReturnType<typeof ts>;
  description: string | null; amountUsd: number | null; receiptUrl: string | null; amountKrw?: number; currency?: string;
};

export async function ledger(ctx: Ctx): Promise<Response> {
  const employer = ctx.user.accountType === "EMPLOYER";
  if (employer && !ctx.user.companyId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [employer ? ctx.user.companyId : ctx.user.id];
  let sql = "SELECT id, type, amount_micro_credits, balance_after, reference_id, created_at, description, amount_usd_cents, receipt_url, amount_krw FROM billing_ledger WHERE "
    + (employer ? "company_id = $1 AND user_id IS NULL" : "user_id = $1");
  // Commit order (seq), as balance_after runs: a row that waited for the owner lock can carry an earlier created_at.
  // The cursor keeps its (createdAt, id) shape; only its id is used.
  if (page.cursor) {
    params.push(page.cursor.id);
    sql += ` AND seq < (SELECT seq FROM billing_ledger WHERE id = $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY seq DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => {
    const item: LedgerItem = {
      id: String(row.id),
      type: String(row.type),
      amountMicroCredits: Number(row.amount_micro_credits),
      balanceAfter: Number(row.balance_after),
      referenceId: (row.reference_id === null || row.reference_id === undefined) ? null : String(row.reference_id),
      createdAt: ts(row.created_at),
      description: (row.description === null || row.description === undefined) ? null : String(row.description),
      amountUsd: (row.amount_usd_cents === null || row.amount_usd_cents === undefined) ? null : Number(row.amount_usd_cents) / 100,
      receiptUrl: (row.receipt_url === null || row.receipt_url === undefined) ? null : String(row.receipt_url),
    };
    if (row.amount_krw !== null && row.amount_krw !== undefined) {
      item.amountKrw = Number(row.amount_krw);
      item.currency = "KRW";
    }
    return { item, createdAt: row.created_at, id: String(row.id) };
  });
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

type IapKind = "PRO" | "ULTRA" | "TOPUP";
type IapApp = "PUSH" | "BOT";

const ANY_APP: Array<IapApp> = ["PUSH", "BOT"];

const appOf = (env: CoreEnv, bundleId: string | undefined): Array<IapApp> =>
  bundleId !== undefined && bundleId === env.APPLE_BOT_BUNDLE_ID ? ["BOT"] : ["PUSH"];

const iapProducts = (env: CoreEnv): Array<{ app: IapApp; productId: string | undefined; kind: IapKind }> => [
  { app: "PUSH", productId: env.IAP_PRODUCT_PRO, kind: "PRO" },
  { app: "PUSH", productId: env.IAP_PRODUCT_ULTRA, kind: "ULTRA" },
  { app: "PUSH", productId: env.IAP_PRODUCT_TOPUP, kind: "TOPUP" },
  { app: "BOT", productId: env.IAP_BOT_PRODUCT_PRO, kind: "PRO" },
  { app: "BOT", productId: env.IAP_BOT_PRODUCT_ULTRA, kind: "ULTRA" },
  { app: "BOT", productId: env.IAP_BOT_PRODUCT_TOPUP, kind: "TOPUP" },
];

const productKind = (env: CoreEnv, productId: string, apps: Array<IapApp>): IapKind | "UNKNOWN" | "MISSING" => {
  const products = iapProducts(env).filter((item) => item.productId && apps.includes(item.app));
  if (!products.length) {return "MISSING";}
  return products.find((item) => item.productId === productId)?.kind ?? "UNKNOWN";
};

const sandboxAllowed = (ctx: Ctx, userId: string): boolean => {
  if (ctx.env.APP_ENV === "development") {return true;}
  const allowed = ctx.env.STORE_SANDBOX_USER_IDS ?? "";
  return allowed.split(",").some((id) => id.trim() === userId);
};

const storePort = (ctx: Ctx): StoreReceipts => ctx.deps.stores
  ?? createStoreReceipts(
    ctx.env,
    withTrace(ctx.traceId ?? ctx.rid, ctx.deps.fetch ?? fetch),
    ctx.now,
  );

// A store transaction belongs to the first account that verifies it; replaying it from another account is refused.
const CLAIM_PURCHASE = "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, expires_at, status, sandbox, bundle_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (original_transaction_id) DO UPDATE SET product_id = EXCLUDED.product_id, bundle_id = COALESCE(EXCLUDED.bundle_id, iap_subscriptions.bundle_id), expires_at = EXCLUDED.expires_at, status = CASE WHEN iap_subscriptions.status = 'REPLACED' THEN iap_subscriptions.status ELSE EXCLUDED.status END, platform = EXCLUDED.platform, sandbox = EXCLUDED.sandbox WHERE iap_subscriptions.user_id = EXCLUDED.user_id RETURNING user_id, status";

const claimPurchase = async (
  ctx: Ctx,
  userId: string,
  platform: "APP_STORE" | "GOOGLE_PLAY",
  receipt: { productId: string; originalTransactionId: string; bundleId?: string; expiresAt: string | null; sandbox?: boolean },
  status: "ACTIVE" | "CONSUMED",
  named: boolean,
): Promise<void> => {
  const row = await one(ctx.deps.query, CLAIM_PURCHASE,
    [crypto.randomUUID(), userId, platform, receipt.originalTransactionId, receipt.productId, receipt.expiresAt, status, receipt.sandbox === true, receipt.bundleId ?? null]);
  if (!row) {throw named ? otherAccount() : new HttpError(409, "CONFLICT", "purchase belongs to another account");}
  if (row.status === "REPLACED") {throw new HttpError(400, "VALIDATION_ERROR", "purchase is not valid");}
};

const otherAccount = (): HttpError => new HttpError(409, "PURCHASE_OTHER_ACCOUNT", "purchase was made by another account");

/** An account that can still use what it bought: it exists and no deletion was asked for. */
const liveAccount = async (q: Query, userId: string): Promise<boolean> =>
  Boolean(await one(q, "SELECT 1 FROM users WHERE id = $1 AND deletion_requested_at IS NULL", [userId]));

const SET_PLAN = "UPDATE users SET plan = $2, subscription_status = 'ACTIVE', period_ends_at = COALESCE($3::timestamptz, period_ends_at) WHERE id = $1";
const PURCHASE_ROW = "SELECT user_id, expires_at FROM iap_subscriptions WHERE original_transaction_id = $1";
const MOVE_PURCHASE = "UPDATE iap_subscriptions SET user_id = $2, detached_at = NULL WHERE original_transaction_id = $1";
const END_PLAN = "UPDATE users SET plan = 'FREE', subscription_status = 'CANCELED' WHERE id = $1 AND " + STRIPE_LAPSED;

/**
 * Locks the caller and every account the purchase touches, by id so two calls cannot block each other. A purchase naming an
 * account that is gone moves to the caller, unless a live account holds it. True when the moved period was already paid.
 */
const claimNamed = async (ctx: Ctx, receipt: { originalTransactionId: string; expiresAt: string | null }, named: string | null, pack: boolean): Promise<boolean> => {
  const q = ctx.deps.query;
  const holder = named ? (await one(q, PURCHASE_ROW, [receipt.originalTransactionId]))?.user_id : null;
  const accounts = new Set([ctx.user.id, named, holder ? String(holder) : null].filter((id): id is string => Boolean(id)));
  for (const id of [...accounts].sort((a, b) => a.localeCompare(b))) {await lockOwner(q, "PERSONAL", id);}
  if (!named) {return false;}
  if (await liveAccount(q, named) || pack) {throw otherAccount();}
  const row = await one(q, PURCHASE_ROW + " FOR UPDATE", [receipt.originalTransactionId]);
  if (!row) {return false;}
  const owner = (row.user_id === null || row.user_id === undefined) ? null : String(row.user_id);
  if (owner === ctx.user.id) {return false;}
  if (owner && await liveAccount(q, owner)) {throw otherAccount();}
  await query(q, MOVE_PURCHASE, [receipt.originalTransactionId, ctx.user.id]);
  if (owner && (await currentStore(q, owner, ctx.now))?.live !== true) {await query(q, END_PLAN, [owner, storeCutoff(ctx.now)]);}
  const paidUntil = storeExpiry(row.expires_at);
  return paidUntil !== null && receipt.expiresAt !== null && Date.parse(paidUntil) >= Date.parse(receipt.expiresAt);
};

/** One credit pack, once: its purchase row and its ledger row. The caller holds the account's lock. */
const bookPack = async (
  ctx: Ctx, userId: string, platform: Parameters<typeof claimPurchase>[2], receipt: Parameters<typeof claimPurchase>[3], named: boolean,
): Promise<void> => {
  await claimPurchase(ctx, userId, platform, receipt, "CONSUMED", named);
  await userLedger(ctx, userId, topupMicro(receipt.productId), receipt.originalTransactionId);
};

const requireKind = (env: CoreEnv, productId: string, apps: Array<IapApp>): IapKind => {
  const kind = productKind(env, productId, apps);
  if (kind === "MISSING") {throw new HttpError(503, "BILLING_MISCONFIGURED", "iap products are not configured");}
  if (kind === "UNKNOWN") {throw new HttpError(400, "VALIDATION_ERROR", "unknown product", { field: "productId" });}
  return kind;
};

const LINK_HOPS = 5;

const knownLink = async (ctx: Ctx, stores: StoreReceipts, linkedToken: string, token: string): Promise<string | null> => {
  let link = linkedToken;
  for (let hop = 0; link !== token; hop++) {
    const row = await one(ctx.deps.query, "SELECT user_id FROM iap_subscriptions WHERE original_transaction_id = $1 AND platform = 'GOOGLE_PLAY'", [link]);
    if (row) {
      if (String(row.user_id) !== ctx.user.id) {throw new HttpError(409, "CONFLICT", "purchase belongs to another account");}
      return link;
    }
    const next = hop < LINK_HOPS ? await stores.googleLinkedToken(link) : undefined;
    if (!next) {return null;}
    link = next;
  }
  return null;
};

export const verifyIap = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const platform = body.platform;
  if (platform !== "APP_STORE" && platform !== "GOOGLE_PLAY") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "platform" });
  }
  if (typeof body.productId !== "string" || !body.productId) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "productId" });
  }
  const kind = requireKind(ctx.env, body.productId, ANY_APP);
  if (platform === "APP_STORE" && (typeof body.signedTransaction !== "string" || !body.signedTransaction)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "signedTransaction" });
  }
  if (platform === "GOOGLE_PLAY" && (typeof body.purchaseToken !== "string" || !body.purchaseToken)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "purchaseToken" });
  }
  const stores = storePort(ctx);
  const receipt: Awaited<ReturnType<StoreReceipts["verifyGoogle"]>> & { superseded?: boolean; accountToken?: string } = platform === "APP_STORE"
    ? await stores.verifyApple(String(body.signedTransaction))
    : await stores.verifyGoogle(String(body.purchaseToken), body.productId, kind !== "TOPUP");
  if (receipt.sandbox === true && !sandboxAllowed(ctx, ctx.user.id)) {
    throw new HttpError(400, "VALIDATION_ERROR", "purchase is not valid");
  }
  // Only an App Store receipt carries the account it was bought for.
  const named = receipt.accountToken && receipt.accountToken !== ctx.user.id ? receipt.accountToken : null;
  if (receipt.superseded === true) {
    if (named && await liveAccount(ctx.deps.query, named)) {throw otherAccount();}
    return data(200, { plan: ctx.user.plan || null, periodEndsAt: ts(ctx.user.periodEndsAt) }, ctx.rid);
  }
  const current = requireKind(ctx.env, receipt.productId, appOf(ctx.env, receipt.bundleId));
  if (current !== kind && !(receipt.deferredProductId && productKind(ctx.env, receipt.deferredProductId, appOf(ctx.env, receipt.bundleId)) === kind)) {
    throw new HttpError(400, "VALIDATION_ERROR", "unknown product", { field: "productId" });
  }
  if (kind !== "TOPUP" && (receipt.expiresAt !== null && receipt.expiresAt !== undefined) && Date.parse(receipt.expiresAt) <= ctx.now.getTime()) {
    throw new HttpError(400, "VALIDATION_ERROR", "purchase is not valid");
  }
  const linked = receipt.linkedPurchaseToken
    ? await knownLink(ctx, stores, receipt.linkedPurchaseToken, receipt.originalTransactionId)
    : null;
  await inTransactionOf(ctx)(async (q) => {
    const tx: Ctx = { ...ctx, deps: { ...ctx.deps, query: q } };
    const paidBefore = await claimNamed(tx, receipt, named, kind === "TOPUP");
    const known = await one(q, "SELECT 1 FROM iap_subscriptions WHERE original_transaction_id = $1", [receipt.originalTransactionId]);
    if (kind === "TOPUP") {
      await bookPack(tx, ctx.user.id, platform, receipt, named !== null);
      return;
    }
    await claimPurchase(tx, ctx.user.id, platform, receipt, "ACTIVE", named !== null);
    await query(q, SET_PLAN, [ctx.user.id, current, receipt.expiresAt]);
    const lapsed = linked
      ? await one(q, "SELECT 1 FROM iap_subscriptions WHERE original_transaction_id = $1 AND (status = 'CANCELED' OR (status = 'ACTIVE' AND expires_at <= $2::timestamptz))", [linked, ctx.now.toISOString()])
      : null;
    if (linked) {
      await query(q,
        "UPDATE iap_subscriptions SET status = 'REPLACED' WHERE original_transaction_id = $1 AND user_id = $2 AND status NOT IN ('CONSUMED', 'REFUNDED')",
        [linked, ctx.user.id]);
    }
    const replacement = Boolean(receipt.linkedPurchaseToken) && !lapsed && !known;
    await grantStorePeriod(q, {
      userId: ctx.user.id, token: receipt.originalTransactionId, expiresAt: receipt.expiresAt,
      amount: replacement || paidBefore || receipt.grace === true ? 0 : grantMicro("PERSONAL", current), now: ctx.now, fresh: !known, sandbox: receipt.sandbox === true,
      receipt: receipt.grace === true ? "grace" : "paid",
    });
  });
  if (kind === "TOPUP") {return data(200, { plan: ctx.user.plan || null, periodEndsAt: ts(ctx.user.periodEndsAt) }, ctx.rid);}
  return data(200, { plan: current, periodEndsAt: ts(receipt.expiresAt) }, ctx.rid);
};

// One transaction per notice, holding the user row lock as the Stripe webhook does: a refund reads what is left and writes it
// back, and enqueueJob takes the same lock, so a job cannot reserve credits in between.
const grantNote = (
  ctx: Ctx,
  notificationType: string,
  transactionId: string,
  productId: string,
  expiresAt: string | null,
  sandbox = false,
  grace = false,
  bundleId?: string,
): Promise<void> => {
  return inTransactionOf(ctx)((q) => storeNote({ ...ctx, deps: { ...ctx.deps, query: q } }, notificationType, transactionId, productId, expiresAt, sandbox, grace, bundleId));
};

const lockUser = (ctx: Ctx, userId: unknown) => lockOwner(ctx.deps.query, "PERSONAL", String(userId));

const currentStoreSubscription = async (ctx: Ctx, userId: string): Promise<string | null> => {
  const row = await currentStore(ctx.deps.query, userId, ctx.now);
  return row?.live === true ? String(row.original_transaction_id) : null;
};

const storeNote = async (
  ctx: Ctx,
  notificationType: string,
  transactionId: string,
  productId: string,
  expiresAt: string | null,
  sandbox: boolean,
  grace: boolean,
  bundleId?: string,
): Promise<void> => {
  const upper = notificationType.toUpperCase();
  if (upper === "REFUND" || upper === "EXPIRED" || upper === "REVOKE" || upper === "GRACE_PERIOD_EXPIRED") {
    // A top-up row is CONSUMED from verify (REFUNDED once refunded), whatever the product id is configured as today.
    const row = await one(ctx.deps.query,
      "SELECT status = 'REPLACED' AS replaced, user_id, product_id, NOT EXISTS (SELECT 1 FROM billing_ledger l WHERE l.user_id = iap_subscriptions.user_id AND l.type = 'PURCHASE' AND l.reference_id = iap_subscriptions.original_transaction_id) AS unbooked, status IN ('CONSUMED', 'REFUNDED') AS topup FROM iap_subscriptions WHERE original_transaction_id = $1",
      [transactionId]);
    if (row?.user_id) {await lockUser(ctx, row.user_id);}
    let drivesPlan = false;
    let orphan = false;
    if (row?.user_id && row.topup !== true && row.replaced !== true) {
      const current = await currentStoreSubscription(ctx, String(row.user_id));
      drivesPlan = current === transactionId || current === null;
      orphan = current === null;
    }
    await query(ctx.deps.query,
      "UPDATE iap_subscriptions SET status = CASE WHEN status IN ('CONSUMED', 'REFUNDED') THEN 'REFUNDED' WHEN status = 'REPLACED' THEN status ELSE 'CANCELED' END, expires_at = COALESCE($2::timestamptz, expires_at), sandbox = $3 WHERE original_transaction_id = $1",
      [transactionId, expiresAt, sandbox]);
    if (!row?.user_id) {return;}
    // A refunded credit top-up is not the subscription: the plan stays and the pack's credits go.
    if (row.topup === true && ctx.env.IAP_BOT_PRODUCT_TOPUP && row.product_id === ctx.env.IAP_BOT_PRODUCT_TOPUP) {
      await refundTopup(ctx, String(row.user_id), transactionId);
      return;
    }
    // A refund that arrived before any booking left a row without a purchase: there is nothing to take back.
    if (row.topup === true && row.unbooked === true) {return;}
    if (row.topup === true) {
      await takeBack(ctx, { userId: String(row.user_id) }, topupMicro(String(row.product_id)), transactionId);
      return;
    }
    if (drivesPlan) {
      await query(ctx.deps.query,
        "UPDATE users SET plan = 'FREE', subscription_status = 'CANCELED', period_ends_at = COALESCE($3::timestamptz, period_ends_at) WHERE id = $1 AND (NOT $4::boolean OR " + STRIPE_LAPSED + ")",
        [String(row.user_id), storeCutoff(ctx.now), expiresAt, orphan]);
    }
    return;
  }
  const grants = upper === "PURCHASE" || upper === "RENEWAL" || upper === "SUBSCRIBED" || upper === "DID_RENEW";
  if (!grants || !transactionId) {return;}
  const kind = requireKind(ctx.env, productId, appOf(ctx.env, bundleId));
  const row = await one(ctx.deps.query,
    "SELECT user_id FROM iap_subscriptions WHERE original_transaction_id = $1 AND status <> 'REPLACED'",
    [transactionId]);
  if (!row) {return;}
  const userId = String(row.user_id);
  if (sandbox && !sandboxAllowed(ctx, userId)) {return;}
  await lockUser(ctx, userId);
  if (kind === "TOPUP") {
    await userLedger(ctx, userId, topupMicro(productId), transactionId);
    return;
  }
  // An upgrade may have retired this row since the read above; it stays retired.
  const updated = await one(ctx.deps.query,
    "UPDATE iap_subscriptions SET status = 'ACTIVE', product_id = $2, expires_at = COALESCE($3::timestamptz, expires_at), sandbox = $4 WHERE original_transaction_id = $1 AND status <> 'REPLACED' RETURNING expires_at",
    [transactionId, productId, expiresAt, sandbox]);
  if ((await currentStoreSubscription(ctx, userId)) === transactionId) {
    await query(ctx.deps.query, SET_PLAN, [userId, kind, expiresAt]);
    const end = updated?.expires_at;
    await grantStorePeriod(ctx.deps.query, {
      userId, token: transactionId, expiresAt: storeExpiry(end) ?? expiresAt,
      amount: grace ? 0 : grantMicro("PERSONAL", kind), now: ctx.now, fresh: false, sandbox, receipt: grace ? "grace" : "paid",
    });
  }
};

type AppleNote = Awaited<ReturnType<StoreReceipts["decodeAppleNotification"]>>;

/** One subscription the app never reported, as verify books a first purchase. The caller holds the account's lock. */
const bookSubscription = async (ctx: Ctx, userId: string, note: AppleNote, plan: "PRO" | "ULTRA"): Promise<void> => {
  await claimPurchase(ctx, userId, "APP_STORE", note, "ACTIVE", true);
  await query(ctx.deps.query, SET_PLAN, [userId, plan, note.expiresAt]);
  await grantStorePeriod(ctx.deps.query, {
    userId, token: note.originalTransactionId, expiresAt: note.expiresAt,
    amount: grantMicro("PERSONAL", plan), now: ctx.now, fresh: true, sandbox: note.sandbox === true, receipt: "paid",
  });
};

/** Books a purchase the app never reported (a pack, or a subscription of `plan`), for the account it names. The reason when it cannot. */
const bookNotice = async (ctx: Ctx, note: AppleNote, plan?: "PRO" | "ULTRA"): Promise<string | null> => {
  const named = note.accountToken ?? null;
  if (note.sandbox === true && !sandboxAllowed(ctx, named ?? "")) {return null;}
  if (named) {await lockUser(ctx, named);}
  const row = await one(ctx.deps.query, "SELECT user_id, status FROM iap_subscriptions WHERE original_transaction_id = $1", [note.originalTransactionId]);
  if (row) {
    // Booked or refunded already. Only a purchase another account holds is worth a record.
    const holder = (row.user_id === null || row.user_id === undefined) ? null : String(row.user_id);
    return row.status !== "REFUNDED" && named && holder && holder !== named ? "other_account" : null;
  }
  if (!named) {return "no_account_name";}
  if (!await liveAccount(ctx.deps.query, named)) {return "account_gone";}
  if (plan) {await bookSubscription(ctx, named, note, plan);}
  else {await bookPack(ctx, named, "APP_STORE", note, true);}
  return null;
};

/** One record per transaction, however often Apple repeats the notice. */
const recordUnbooked = (ctx: Ctx, note: AppleNote, reason: string): Promise<void> => inTransactionOf(ctx)(async (q) => {
  await query(q, "SELECT pg_advisory_xact_lock(hashtext($1))", [note.originalTransactionId]);
  const transaction = ` transaction=${note.originalTransactionId} reason=`;
  if (await one(q, "SELECT 1 FROM ops_alerts WHERE kind = 'iap_notice_unbooked' AND position($1 in detail) > 0", [transaction])) {return;}
  await recordOpsAlert({ ...ctx, deps: { ...ctx.deps, query: q } }, "iap_notice_unbooked", `product=${note.productId}${transaction}${reason}`);
});

/**
 * A purchase refunded before it was booked keeps a row, so a late purchase notice books nothing: REFUNDED for a pack, CANCELED
 * with the refunded period's end for a subscription. A subscription row needs a live account, as a row without one would shut
 * out whoever subscribes again.
 */
const keepRefund = async (ctx: Ctx, note: AppleNote, status: "REFUNDED" | "CANCELED"): Promise<boolean> => {
  const named = note.accountToken ?? null;
  if (note.sandbox === true && !sandboxAllowed(ctx, named ?? "")) {return false;}
  if (named) {await lockUser(ctx, named);}
  if (status === "CANCELED" && !(named && await liveAccount(ctx.deps.query, named))) {return false;}
  const kept = await query(ctx.deps.query,
    "INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, status, sandbox, bundle_id, detached_at, expires_at) SELECT $1, u.id, 'APP_STORE', $3, $4, $7::text, $5, $6, CASE WHEN u.id IS NULL THEN now() END, $8::timestamptz FROM (SELECT 1) one LEFT JOIN users u ON u.id = $2::uuid ON CONFLICT (original_transaction_id) DO NOTHING",
    [crypto.randomUUID(), named, note.originalTransactionId, note.productId, note.sandbox === true, note.bundleId ?? null, status, note.expiresAt]);
  return kept.rowCount === 1;
};

const SUBSCRIPTION_ROW = "SELECT user_id, expires_at, status FROM iap_subscriptions WHERE original_transaction_id = $1";

/**
 * An Apple subscription notice. Apple delivers notices late and again, so the signed expiresDate orders them, never the arrival.
 * The reason when a purchase cannot be booked.
 */
const subscriptionNotice = (ctx: Ctx, note: AppleNote, plan: "PRO" | "ULTRA"): Promise<string | null> => inTransactionOf(ctx)(async (q) => {
  const tx: Ctx = { ...ctx, deps: { ...ctx.deps, query: q } };
  const type = note.notificationType.toUpperCase();
  // An upgrade starts its period at once; a downgrade shows with the next renewal.
  const grant = type === "SUBSCRIBED" || type === "DID_RENEW" || (type === "DID_CHANGE_RENEWAL_PREF" && note.subtype === "UPGRADE");
  const read = () => one(q, SUBSCRIPTION_ROW, [note.originalTransactionId]);
  const seen = await read();
  const owner = seen ? seen.user_id : note.accountToken;
  if (owner) {await lockUser(tx, owner);}
  const row = await read();
  if (!row) {
    // The row a refund leaves must not reach storeNote: nothing was given, so the plan stays.
    if ((type === "REFUND" || type === "REVOKE") && await keepRefund(tx, note, "CANCELED")) {return null;}
    if (grant && note.expiresAt !== null && Date.parse(note.expiresAt) > ctx.now.getTime()) {return bookNotice(tx, note, plan);}
  } else {
    const end = storeExpiry(row.expires_at);
    const newer = end && note.expiresAt ? Date.parse(note.expiresAt) - Date.parse(end) : 1;
    // About an older period, or about one that already ended or was refunded: nothing more to give or to take.
    if (newer < 0 || (newer === 0 && row.status === "CANCELED")) {return null;}
    // A purged account's row has nobody to grant to.
    if (grant && !row.user_id) {return null;}
  }
  await storeNote(tx, grant ? "DID_RENEW" : type, note.originalTransactionId, note.productId, note.expiresAt, note.sandbox === true, false, note.bundleId);
  return null;
});

export const appleWebhook = async (ctx: Ctx): Promise<Response> => {
  const raw = await ctx.request.text();
  if (!raw) {throw new HttpError(400, "VALIDATION_ERROR", "unreadable body");}
  const note = await storePort(ctx).decodeAppleNotification(raw);
  const type = note.notificationType.toUpperCase();
  const app = appOf(ctx.env, note.bundleId);
  const kind = productKind(ctx.env, note.productId, app);
  if (type === "ONE_TIME_CHARGE" && note.originalTransactionId) {
    if (requireKind(ctx.env, note.productId, app) !== "TOPUP") {throw new HttpError(400, "VALIDATION_ERROR", "unknown product", { field: "productId" });}
    const reason = await inTransactionOf(ctx)((q) => bookNotice({ ...ctx, deps: { ...ctx.deps, query: q } }, note));
    if (reason) {await recordUnbooked(ctx, note, reason);}
    return data(200, { received: true }, ctx.rid);
  }
  if ((kind === "PRO" || kind === "ULTRA") && note.originalTransactionId) {
    const reason = await subscriptionNotice(ctx, note, kind);
    if (reason) {await recordUnbooked(ctx, note, reason);}
    return data(200, { received: true }, ctx.rid);
  }
  if ((type === "REFUND" || type === "REVOKE") && note.originalTransactionId && kind === "TOPUP") {
    await inTransactionOf(ctx)((q) => keepRefund({ ...ctx, deps: { ...ctx.deps, query: q } }, note, "REFUNDED"));
  }
  await grantNote(ctx, note.notificationType, note.originalTransactionId, note.productId, note.expiresAt, note.sandbox === true, false, note.bundleId);
  return data(200, { received: true }, ctx.rid);
};

export const googleWebhook = async (ctx: Ctx): Promise<Response> => {
  const raw = await ctx.request.text();
  if (!raw) {throw new HttpError(400, "VALIDATION_ERROR", "unreadable body");}
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  const note = await storePort(ctx).decodeGoogleNotification(body, ctx.request.headers.get("authorization"));
  let expiresAt = note.expiresAt;
  let sandbox = false;
  let grace = false;
  let productId = note.productId;
  let bundleId: string | undefined;
  const pushed = googlePlayPubsub(body);
  const hasSubscriptionNotification = Boolean(pushed?.subscriptionNotification) && typeof pushed?.subscriptionNotification === "object";
  if (hasSubscriptionNotification) {
    const upper = String(note.notificationType).toUpperCase();
    const grant = upper === "PURCHASE" || upper === "RENEWAL" || upper === "SUBSCRIBED" || upper === "DID_RENEW";
    if (grant && note.purchaseToken && note.productId) {
      const verified = await storePort(ctx).verifyGoogle(note.purchaseToken, note.productId, true);
      expiresAt = verified.expiresAt;
      sandbox = verified.sandbox === true;
      grace = verified.grace === true;
      productId = verified.productId || productId;
      bundleId = verified.bundleId;
    }
  }
  await grantNote(ctx, note.notificationType, note.purchaseToken, productId, expiresAt, sandbox, grace, bundleId);
  return data(200, { received: true }, ctx.rid);
};
