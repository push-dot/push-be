import { boundTransaction, grantPeriod, lockOwner } from "../billing/credits.ts";
import {
  TOSS_PACK_CREDITS, TOSS_PRICES, TossError, chargeBillingKey, confirmPayment, deleteBillingKey, isUnsettled, issueBillingKey, paymentByOrder,
} from '../billing/toss.ts';
import type { TossPayment, TossPlan } from '../billing/toss.ts';
import { base64ToBytes, bytesToBase64, decryptAes, encryptAes, masterKey } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query, QueryResult, Row } from "../db.ts";
import { HttpError, data, noContent, uuid5Url } from "../http.ts";
import type { Ctx } from "../types.ts";
import {
  EMPLOYER_PLANS, MAX_PACKS, PACK_MICRO, TOPUP_DESCRIPTION, companyLedger, employerPlanOf, inTransactionOf, planDescription,
} from "./billing.ts";
import { requireJob } from "./notification-jobs.ts";
import { readObject } from "./recruiting-shared.ts";

const MAX_FAILURES = 3;
const RENEW_BATCH = 50;
const PLAN_LOOKUP_AFTER_MS = 10 * 60_000;
const TOPUP_LOOKUP_AFTER_MS = 60 * 60_000;
const STUCK_AFTER_MS = 24 * 3_600_000;
// Past our 10s request timeout plus slack, Toss not knowing an order means it never received the charge.
const ABSENT_AFTER_MS = 2 * 60_000;
const CLOSED_PAYMENT = new Set(["ABORTED", "EXPIRED", "CANCELED"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const subscriptionIdOf = (companyId: string): string => "toss-" + companyId;

const addMonth = (from: Date): Date => {
  const target = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return target;
};

const requireAdmin = (ctx: Ctx): string => {
  if (!ctx.env.TOSS_SECRET_KEY) {throw new HttpError(503, "NOT_CONFIGURED", "billing is not configured");}
  if (ctx.user.accountType !== "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "admin required");}
  if (!ctx.user.companyId) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (ctx.user.companyRole !== "ADMIN") {throw new HttpError(403, "FORBIDDEN", "admin required");}
  return ctx.user.companyId;
};

const isTossPlan = (value: string): value is TossPlan => EMPLOYER_PLANS.has(value);

const requirePlan = (value: unknown): TossPlan => {
  if (typeof value !== "string" || !isTossPlan(value)) {throw new HttpError(400, "VALIDATION_ERROR", "unsupported plan", { field: "planId" });}
  return value;
};

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== "string" || value.trim() === "") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field });}
  return value;
};

const providerError = (err: unknown): HttpError => {
  if (err instanceof HttpError) {return err;}
  if (isUnsettled(err)) {return new HttpError(502, "PROVIDER_ERROR", "toss request failed");}
  if (err instanceof TossError && err.status >= 400 && err.status < 500) {return new HttpError(402, "PAYMENT_FAILED", "payment was declined", { code: err.code });}
  return new HttpError(502, "PROVIDER_ERROR", "toss request failed");
};

const cipher = async (ctx: Ctx): Promise<CryptoKey> => {
  if (!ctx.env.TOKEN_ENCRYPTION_KEY) {throw new HttpError(503, "NOT_CONFIGURED", "token encryption is not configured");}
  return masterKey(ctx.env.TOKEN_ENCRYPTION_KEY);
};

const seal = async (ctx: Ctx, companyId: string, billingKey: string): Promise<string> => {
  const sealed = await encryptAes(await cipher(ctx), billingKey, companyId, "toss");
  return bytesToBase64(sealed.nonce) + ":" + bytesToBase64(sealed.ciphertext);
};

const unseal = async (ctx: Ctx, companyId: string, stored: string): Promise<string> => {
  const [nonce, ciphertext] = stored.split(":");
  return decryptAes(await cipher(ctx), base64ToBytes(ciphertext ?? ""), base64ToBytes(nonce ?? ""), companyId, "toss");
};

const customerKeyOf = async (ctx: Ctx, companyId: string): Promise<string> => {
  await query(ctx.deps.query,
    "INSERT INTO toss_billing (company_id, customer_key, updated_at) VALUES ($1, $2, $3) ON CONFLICT (company_id) DO NOTHING",
    [companyId, crypto.randomUUID(), ctx.now.toISOString()]);
  const row = await one(ctx.deps.query, "SELECT customer_key FROM toss_billing WHERE company_id = $1", [companyId]);
  if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  return String(row.customer_key);
};

const settle = (ctx: Ctx, companyId: string, work: (tx: Ctx) => Promise<void>): Promise<void> => inTransactionOf(ctx)(async (q) => {
  await boundTransaction(q, "15s");
  await lockOwner(q, "EMPLOYER", companyId);
  await work({ ...ctx, deps: { ...ctx.deps, query: q } });
});

type NewOrder = {
  orderId: string; companyId: string; kind: "PLAN" | "TOPUP"; plan: TossPlan | null; packs: number | null; amount: number; periodStart: Date | null; sealedKey: string | null;
};

const addOrder = (ctx: Ctx, order: NewOrder): Promise<QueryResult> => query(ctx.deps.query,
  "INSERT INTO toss_orders (order_id, company_id, kind, plan, packs, amount, status, created_at, period_start, billing_key_enc) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, $9) ON CONFLICT (order_id) DO NOTHING",
  [order.orderId, order.companyId, order.kind, order.plan, order.packs, order.amount, ctx.now.toISOString(), order.periodStart?.toISOString() ?? null, order.sealedKey]);

/** An order that ends without its key becoming the plan's key leaves the key for endOldKeys. */
const keepOrderKey = (ctx: Ctx, orderId: string): Promise<QueryResult> => query(ctx.deps.query,
  "INSERT INTO toss_old_keys (billing_key_enc, company_id, created_at) SELECT billing_key_enc, company_id, $2::timestamptz FROM toss_orders WHERE order_id = $1 AND status = 'PENDING' AND billing_key_enc IS NOT NULL AND company_id IS NOT NULL ON CONFLICT DO NOTHING",
  [orderId, ctx.now.toISOString()]);

const failOrder = async (ctx: Ctx, orderId: string): Promise<boolean> => {
  await keepOrderKey(ctx, orderId);
  return (await query(ctx.deps.query,
    "UPDATE toss_orders SET status = 'FAILED', billing_key_enc = NULL WHERE order_id = $1 AND status = 'PENDING'", [orderId])).rowCount > 0;
};

const paidOrder = (ctx: Ctx, orderId: string, payment: TossPayment): Promise<QueryResult> => query(ctx.deps.query,
  "UPDATE toss_orders SET payment_key = $2, receipt_url = $3 WHERE order_id = $1 AND status = 'PENDING'",
  [orderId, payment.paymentKey, payment.receiptUrl]);

const doneOrder = async (ctx: Ctx, orderId: string, payment: TossPayment): Promise<boolean> => (await query(ctx.deps.query,
  "UPDATE toss_orders SET status = 'DONE', payment_key = $2, receipt_url = $3, billing_key_enc = NULL WHERE order_id = $1 AND status = 'PENDING'",
  [orderId, payment.paymentKey, payment.receiptUrl])).rowCount > 0;

const activate = async (tx: Ctx, input: { companyId: string; plan: TossPlan; orderId: string; payment: TossPayment; start: Date; sealedKey: string | null }): Promise<void> => {
  if (!await doneOrder(tx, input.orderId, input.payment)) {return;}
  const end = addMonth(input.start);
  const amount = TOSS_PRICES[input.plan];
  if (input.sealedKey) {
    await query(tx.deps.query,
      "INSERT INTO toss_old_keys (billing_key_enc, company_id, created_at) SELECT billing_key_enc, company_id, $3::timestamptz FROM toss_billing WHERE company_id = $1 AND billing_key_enc <> $2 ON CONFLICT DO NOTHING",
      [input.companyId, input.sealedKey, tx.now.toISOString()]);
  }
  // Only a first charge (it carries a new billing key) starts a subscription; a late renewal keeps a cancel made meanwhile.
  await query(tx.deps.query,
    "UPDATE toss_billing SET billing_key_enc = COALESCE($2, billing_key_enc), plan = $3, period_start = $4, period_end = $5, next_charge_at = $5, canceled_at = CASE WHEN $2::text IS NULL THEN canceled_at ELSE (SELECT c.deletion_requested_at FROM companies c WHERE c.id = $1) END, failures = 0, updated_at = $4 WHERE company_id = $1",
    [input.companyId, input.sealedKey, input.plan, input.start.toISOString(), end.toISOString()]);
  await query(tx.deps.query, "UPDATE companies SET plan = $2, credit_period_start = $3 WHERE id = $1", [input.companyId, input.plan, input.start.toISOString()]);
  await companyLedger(tx, input.companyId, 0, input.orderId, {
    description: planDescription(input.plan), amountUsdCents: null, receiptUrl: input.payment.receiptUrl, amountKrw: amount,
  });
  await grantPeriod(tx.deps.query, { companyId: input.companyId, subscriptionId: subscriptionIdOf(input.companyId), periodStart: input.start, plan: input.plan, carry: 0, now: tx.now });
};

const creditTopup = async (tx: Ctx, input: { companyId: string; orderId: string; payment: TossPayment; packs: number; amount: number }): Promise<void> => {
  if (!await doneOrder(tx, input.orderId, input.payment)) {return;}
  await companyLedger(tx, input.companyId, input.packs * PACK_MICRO, input.orderId, {
    description: TOPUP_DESCRIPTION, amountUsdCents: null, receiptUrl: input.payment.receiptUrl, amountKrw: input.amount,
  });
};

// The billing key stays until endBillingKeys has deleted it at Toss.
const drop = (ctx: Ctx, companyId: string): Promise<void> => settle(ctx, companyId, async (tx) => {
  await query(tx.deps.query,
    "UPDATE toss_billing SET plan = NULL, next_charge_at = NULL, failures = 0, updated_at = $2 WHERE company_id = $1",
    [companyId, tx.now.toISOString()]);
  await query(tx.deps.query, "UPDATE companies SET plan = NULL, credit_period_start = NULL WHERE id = $1", [companyId]);
});

export const billingAuth = async (ctx: Ctx): Promise<Response> => {
  const companyId = requireAdmin(ctx);
  const body = await readObject(ctx.request);
  const plan = requirePlan(body.planId);
  const customerKey = await customerKeyOf(ctx, companyId);
  return data(200, { customerKey, planId: plan, amount: TOSS_PRICES[plan], orderName: planDescription(plan) }, ctx.rid);
};

const firstChargesInDoubt = (ctx: Ctx, companyId: string): Promise<QueryResult> => query(ctx.deps.query,
  "SELECT order_id, company_id, kind, plan, amount, period_start, billing_key_enc, created_at FROM toss_orders WHERE company_id = $1 AND kind = 'PLAN' AND status = 'PENDING' AND payment_key IS NULL AND billing_key_enc IS NOT NULL ORDER BY created_at DESC",
  [companyId]);

const planResult = (ctx: Ctx, activated: boolean, plan: unknown, amount: unknown, payment: TossPayment): Response => {
  if (!activated) {throw new HttpError(409, "INVALID_TRANSITION", "a newer plan replaced this payment");}
  return data(200, { plan, amount: Number(amount), receiptUrl: payment.receiptUrl }, ctx.rid);
};

export const billingConfirm = async (ctx: Ctx): Promise<Response> => {
  const companyId = requireAdmin(ctx);
  const body = await readObject(ctx.request);
  const authKey = requireText(body.authKey, "authKey");
  const customerKey = requireText(body.customerKey, "customerKey");
  const plan = requirePlan(body.planId);
  const row = await one(ctx.deps.query, "SELECT customer_key FROM toss_billing WHERE company_id = $1", [companyId]);
  if (!row) {throw new HttpError(409, "INVALID_TRANSITION", "billing auth required");}
  if (String(row.customer_key) !== customerKey) {throw new HttpError(403, "FORBIDDEN", "customer key mismatch");}
  const amount = TOSS_PRICES[plan];
  // A retry of the same auth reuses the order, so Toss answers it from the first attempt instead of charging again.
  const orderId = await uuid5Url(`toss-first:${companyId}:${plan}:${authKey}`);
  // An earlier attempt whose outcome never reached us is resolved at Toss before anything new is charged.
  let resumed: Row | null = null;
  for (const earlier of (await firstChargesInDoubt(ctx, companyId)).rows) {
    const id = String(earlier.order_id);
    let found: TossPayment | null;
    try {
      found = await paymentByOrder(ctx, id);
    } catch (error) {
      throw providerError(error);
    }
    if (found?.status === "DONE" && found.paymentKey) {
      await paidOrder(ctx, id, found);
      return planResult(ctx, await settlePaid(ctx, { ...earlier, payment_key: found.paymentKey, receipt_url: found.receiptUrl }), earlier.plan, earlier.amount, found);
    }
    // The authKey of this very order is spent, so its stored billing key is the only way to charge it.
    if (!found && id === orderId) {
      resumed = earlier;
      continue;
    }
    const absent = found ? CLOSED_PAYMENT.has(found.status) : new Date(String(earlier.created_at)).getTime() < ctx.now.getTime() - ABSENT_AFTER_MS;
    if (!absent) {throw new HttpError(409, "PAYMENT_IN_PROGRESS", "an earlier payment is still being processed");}
    await failOrder(ctx, id);
    if (id === orderId) {throw new HttpError(402, "PAYMENT_FAILED", "payment was declined", { code: found?.status ?? "" });}
  }
  let billingKey: string;
  let sealedKey: string;
  if (resumed) {
    sealedKey = String(resumed.billing_key_enc);
    billingKey = await unseal(ctx, companyId, sealedKey);
  } else {
    try {
      billingKey = await issueBillingKey(ctx, authKey, customerKey);
    } catch (error) {
      throw providerError(error);
    }
    sealedKey = await seal(ctx, companyId, billingKey);
    await addOrder(ctx, { orderId, companyId, kind: "PLAN", plan, packs: null, amount, periodStart: ctx.now, sealedKey });
  }
  let payment: TossPayment;
  try {
    payment = await chargeBillingKey(ctx, { billingKey, customerKey, amount, orderId, orderName: planDescription(plan), idempotencyKey: "toss-first-" + orderId });
  } catch (error) {
    if (!isUnsettled(error)) {
      await failOrder(ctx, orderId);
      throw providerError(error);
    }
    // The order stays pending for the next attempt or the renewal job unless Toss already has it paid.
    const found = await paymentByOrder(ctx, orderId).catch(() => null);
    if (found?.status !== "DONE" || !found.paymentKey) {throw providerError(error);}
    payment = found;
  }
  if (payment.status !== "DONE") {
    if (!CLOSED_PAYMENT.has(payment.status)) {throw new HttpError(409, "PAYMENT_IN_PROGRESS", "the payment is still being processed");}
    await failOrder(ctx, orderId);
    throw new HttpError(402, "PAYMENT_FAILED", "payment was declined", { code: payment.status });
  }
  await paidOrder(ctx, orderId, payment);
  const start = resumed ? new Date(String(resumed.period_start)) : ctx.now;
  return planResult(ctx, await settlePlan(ctx, { companyId, plan, orderId, payment, start, sealedKey }), plan, amount, payment);
};

export const tossTopup = async (ctx: Ctx): Promise<Response> => {
  const companyId = requireAdmin(ctx);
  const body = await readObject(ctx.request);
  const packs = body.packs;
  if (typeof packs !== "number" || !Number.isSafeInteger(packs) || packs < 1 || packs > MAX_PACKS) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be an integer from 1 to " + MAX_PACKS, { field: "packs" });
  }
  const orderId = crypto.randomUUID();
  const amount = packs * TOSS_PRICES.pack;
  const customerKey = await customerKeyOf(ctx, companyId);
  await addOrder(ctx, { orderId, companyId, kind: "TOPUP", plan: null, packs, amount, periodStart: null, sealedKey: null });
  return data(200, { orderId, amount, orderName: `크레딧 ${packs}팩`, customerKey }, ctx.rid);
};

export const tossTopupConfirm = async (ctx: Ctx): Promise<Response> => {
  const companyId = requireAdmin(ctx);
  const body = await readObject(ctx.request);
  const paymentKey = requireText(body.paymentKey, "paymentKey");
  const orderId = requireText(body.orderId, "orderId");
  if (!UUID.test(orderId)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "orderId" });}
  if (typeof body.amount !== "number" || !Number.isSafeInteger(body.amount)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "amount" });}
  const order = await one(ctx.deps.query,
    "SELECT kind, packs, amount, status, receipt_url FROM toss_orders WHERE order_id = $1 AND company_id = $2", [orderId, companyId]);
  if (!order || order.kind !== "TOPUP") {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (Number(order.amount) !== body.amount) {throw new HttpError(400, "VALIDATION_ERROR", "amount does not match the order", { field: "amount" });}
  const creditsAdded = Number(order.packs) * TOSS_PACK_CREDITS;
  if (order.status === "DONE") {return data(200, { creditsAdded, receiptUrl: (order.receipt_url === null || order.receipt_url === undefined) ? null : String(order.receipt_url) }, ctx.rid);}
  if (order.status !== "PENDING") {throw new HttpError(409, "INVALID_TRANSITION", "order is closed");}
  let payment: TossPayment;
  try {
    payment = await confirmPayment(ctx, { paymentKey, orderId, amount: body.amount });
  } catch (error) {
    throw providerError(error);
  }
  if (payment.status !== "DONE") {throw new HttpError(402, "PAYMENT_FAILED", "payment was declined", { code: payment.status });}
  const paid = { ...payment, paymentKey };
  await paidOrder(ctx, orderId, paid);
  await settle(ctx, companyId, (tx) => creditTopup(tx, { companyId, orderId, payment: paid, packs: Number(order.packs), amount: Number(order.amount) }));
  return data(200, { creditsAdded, receiptUrl: payment.receiptUrl }, ctx.rid);
};

export const tossCancel = async (ctx: Ctx): Promise<Response> => {
  const companyId = requireAdmin(ctx);
  const row = await one(ctx.deps.query, "SELECT plan FROM toss_billing WHERE company_id = $1", [companyId]);
  if (!row || (row.plan === null || row.plan === undefined)) {throw new HttpError(409, "INVALID_TRANSITION", "no active subscription");}
  await query(ctx.deps.query,
    "UPDATE toss_billing SET canceled_at = COALESCE(canceled_at, $2), updated_at = $2 WHERE company_id = $1", [companyId, ctx.now.toISOString()]);
  return noContent(ctx.rid);
};

/** Part of the account deletion: from here on nothing is charged. The paid plan runs to its end, in case the admin comes back. */
export const stopTossRenewal = (q: Query, companyId: string, now: Date): Promise<QueryResult> => query(q,
  "UPDATE toss_billing SET canceled_at = COALESCE(canceled_at, $2), updated_at = $2 WHERE company_id = $1", [companyId, now.toISOString()]);

const LEAVING = "EXISTS (SELECT 1 FROM companies c WHERE c.id = toss_billing.company_id AND c.deletion_requested_at IS NOT NULL)";

const openKeyAlert = (ctx: Ctx, companyId: string, referenceId: string, customerKey: unknown): Promise<QueryResult> => query(ctx.deps.query,
  // The customer key is how a person finds the card in the Toss console.
  "INSERT INTO billing_alerts (id, company_id, kind, reference_id, detail, created_at) VALUES ($1, $2, 'TOSS_KEY_DELETE', $3, $4, $5) ON CONFLICT (kind, reference_id) DO UPDATE SET resolved_at = NULL, created_at = CASE WHEN billing_alerts.resolved_at IS NULL THEN billing_alerts.created_at ELSE EXCLUDED.created_at END",
  [crypto.randomUUID(), companyId, referenceId, `toss did not delete a billing key of customer ${String(customerKey)}; the job tries again every hour`, ctx.now.toISOString()]);

/** Who still needs this very key. The same card registered twice may carry one key, so the plain keys are compared. */
const keyUse = async (ctx: Ctx, companyId: string, billingKey: string): Promise<"plan" | "order" | null> => {
  const { rows } = await query(ctx.deps.query,
    "SELECT 'plan' AS used_by, billing_key_enc FROM toss_billing WHERE company_id = $1 AND billing_key_enc IS NOT NULL UNION ALL SELECT 'order', billing_key_enc FROM toss_orders WHERE company_id = $1 AND status = 'PENDING' AND billing_key_enc IS NOT NULL",
    [companyId]);
  let use: "plan" | "order" | null = null;
  for (const row of rows) {
    if (await unseal(ctx, companyId, String(row.billing_key_enc)) !== billingKey) {continue;}
    if (row.used_by === "order") {return "order";}
    use = "plan";
  }
  return use;
};

/** Deletes replaced and never used keys at Toss and then here, with the same retry and alert as the key of an ended plan. */
const endOldKeys = async (ctx: Ctx, companyId: string | null): Promise<void> => {
  const { rows } = await query(ctx.deps.query,
    `SELECT o.company_id, o.billing_key_enc, b.customer_key FROM toss_old_keys o LEFT JOIN toss_billing b ON b.company_id = o.company_id WHERE $1::uuid IS NULL OR o.company_id = $1::uuid ORDER BY o.tried_at NULLS FIRST, o.created_at LIMIT ${RENEW_BATCH}`,
    [companyId]);
  for (const row of rows) {
    const id = String(row.company_id);
    const sealedKey = String(row.billing_key_enc);
    const now = ctx.now.toISOString();
    const reference = "old:" + id;
    try {
      const billingKey = await unseal(ctx, id, sealedKey);
      const use = await keyUse(ctx, id, billingKey);
      // An open order may still charge this key: look again once the order is settled.
      if (use === "order") {
        await query(ctx.deps.query, "UPDATE toss_old_keys SET tried_at = $2 WHERE billing_key_enc = $1", [sealedKey, now]);
        continue;
      }
      // A key that is the plan's key again goes when the plan ends.
      if (use === null) {await deleteBillingKey(ctx, billingKey);}
      await query(ctx.deps.query, "DELETE FROM toss_old_keys WHERE billing_key_enc = $1", [sealedKey]);
      await query(ctx.deps.query,
        "UPDATE billing_alerts SET resolved_at = $2 WHERE kind = 'TOSS_KEY_DELETE' AND reference_id = $1 AND resolved_at IS NULL AND NOT EXISTS (SELECT 1 FROM toss_old_keys WHERE company_id = $3::uuid)",
        [reference, now, id]);
    } catch (error) {
      console.error(JSON.stringify({ tossKeyDeleteError: reference, code: error instanceof TossError ? error.code : "INTERNAL" }));
      await query(ctx.deps.query, "UPDATE toss_old_keys SET tried_at = $2 WHERE billing_key_enc = $1", [sealedKey, now]);
      if (companyId === null) {await openKeyAlert(ctx, id, reference, row.customer_key);}
    }
  }
};

/**
 * Deletes billing keys nobody may charge again, at Toss and then here: the plan has ended or the company is leaving.
 * The account deletion calls it for one company; the hourly job repeats it for every key that is left and keeps an
 * alert open meanwhile. The dispatcher reports that alert to the operator once it is a week old.
 */
export const endBillingKeys = async (ctx: Ctx, companyId: string | null = null): Promise<void> => {
  if (!ctx.env.TOSS_SECRET_KEY) {return;}
  const { rows } = await query(ctx.deps.query,
    `SELECT company_id, customer_key, billing_key_enc FROM toss_billing WHERE billing_key_enc IS NOT NULL AND ($1::uuid IS NULL OR company_id = $1::uuid) AND (plan IS NULL OR ${LEAVING}) ORDER BY updated_at LIMIT ${RENEW_BATCH}`,
    [companyId]);
  for (const row of rows) {
    const id = String(row.company_id);
    const now = ctx.now.toISOString();
    try {
      await deleteBillingKey(ctx, await unseal(ctx, id, String(row.billing_key_enc)));
      await query(ctx.deps.query, "UPDATE toss_billing SET billing_key_enc = NULL, updated_at = $2 WHERE company_id = $1 AND billing_key_enc = $3", [id, now, String(row.billing_key_enc)]);
      await query(ctx.deps.query, "UPDATE billing_alerts SET resolved_at = $2 WHERE kind = 'TOSS_KEY_DELETE' AND reference_id = $1 AND resolved_at IS NULL", [id, now]);
    } catch (error) {
      console.error(JSON.stringify({ tossKeyDeleteError: id, code: error instanceof TossError ? error.code : "INTERNAL" }));
      // Last in line for the next run, so a key that keeps failing cannot hold up the others.
      await query(ctx.deps.query, "UPDATE toss_billing SET updated_at = $2 WHERE company_id = $1", [id, now]);
      if (companyId === null) {await openKeyAlert(ctx, id, id, row.customer_key);}
    }
  }
  await endOldKeys(ctx, companyId);
};

type Due = { companyId: string; customerKey: string; sealedKey: string | null; plan: TossPlan | null; periodEnd: Date; canceled: boolean; failures: number };

// The list of due companies is older than the charge. Under the company lock, which a cancel or an account deletion
// also waits for, the row must still be chargeable; the lock is held until Toss has answered.
const whileChargeable = (ctx: Ctx, due: Due, charge: () => Promise<void>): Promise<void> => inTransactionOf(ctx)(async (q) => {
  await boundTransaction(q, "15s");
  await lockOwner(q, "EMPLOYER", due.companyId);
  const row = await one(q,
    `SELECT 1 FROM toss_billing WHERE company_id = $1 AND canceled_at IS NULL AND plan = $2 AND billing_key_enc = $3 AND next_charge_at <= $4 AND NOT ${LEAVING} FOR NO KEY UPDATE`,
    [due.companyId, due.plan, due.sealedKey, ctx.now.toISOString()]);
  if (row) {await charge();}
});

type ChargeState = { ordered: boolean; payment: TossPayment | null; error: unknown };

const renewOne = async (ctx: Ctx, due: Due): Promise<"renewed" | "failed" | "dropped" | "skipped"> => {
  const { companyId, plan } = due;
  if (due.canceled || !plan || !due.sealedKey) {
    await drop(ctx, companyId);
    return "dropped";
  }
  const epoch = Math.floor(due.periodEnd.getTime() / 1000);
  const idempotencyKey = `toss-renew:${companyId}:${epoch}:${due.failures}`;
  const orderId = await uuid5Url(idempotencyKey);
  const amount = TOSS_PRICES[plan];
  const start = addMonth(due.periodEnd) > ctx.now ? due.periodEnd : ctx.now;
  const sealedKey = due.sealedKey;
  const charge: ChargeState = { ordered: false, payment: null, error: null };
  try {
    await whileChargeable(ctx, due, async () => {
      // Outside the transaction, so the order is on record before Toss is asked.
      await addOrder(ctx, { orderId, companyId, kind: "PLAN", plan, packs: null, amount, periodStart: start, sealedKey: null });
      charge.ordered = true;
      try {
        charge.payment = await chargeBillingKey(ctx, { billingKey: await unseal(ctx, companyId, sealedKey), customerKey: due.customerKey, amount, orderId, orderName: planDescription(plan), idempotencyKey });
      } catch (error) {
        charge.error = error;
      }
    });
  } catch (error) {
    // The transaction only holds the lock: once Toss has answered, that answer counts.
    if (!charge.payment && !charge.error) {throw error;}
  }
  if (!charge.ordered) {return "skipped";}
  // The order stays pending: the next run retries it under the same key, or the lookup settles it.
  if (isUnsettled(charge.error)) {return "failed";}
  const { payment } = charge;
  if (payment?.status === "DONE") {
    await paidOrder(ctx, orderId, payment);
    await settlePlan(ctx, { companyId, plan, orderId, payment, start, sealedKey: null });
    return "renewed";
  }
  if (payment && !CLOSED_PAYMENT.has(payment.status)) {return "failed";}
  await failOrder(ctx, orderId);
  return renewalFailed(ctx, companyId, due.failures);
};

const renewalFailed = async (ctx: Ctx, companyId: string, failures: number): Promise<"failed" | "dropped"> => {
  if (failures + 1 >= MAX_FAILURES) {
    await drop(ctx, companyId);
    return "dropped";
  }
  await query(ctx.deps.query, "UPDATE toss_billing SET failures = $2, updated_at = $3 WHERE company_id = $1", [companyId, failures + 1, ctx.now.toISOString()]);
  return "failed";
};

// A later Toss plan order that is paid or may still be, or a Stripe subscription started after the order, replaces it.
const newerPlanExists = async (tx: Ctx, companyId: string, orderId: string): Promise<boolean> => (await query(tx.deps.query,
  "SELECT 1 FROM toss_orders o WHERE o.order_id = $2 AND (EXISTS (SELECT 1 FROM toss_orders newer WHERE newer.company_id = $1 AND newer.kind = 'PLAN' AND newer.status <> 'FAILED' AND newer.created_at > o.created_at) OR EXISTS (SELECT 1 FROM companies c WHERE c.id = $1 AND c.stripe_subscription_created_at > o.created_at))",
  [companyId, orderId])).rowCount > 0;

// The charge went through but a newer plan already runs: close the order and leave the refund to an operator.
const supersede = async (tx: Ctx, companyId: string, orderId: string, payment: TossPayment): Promise<void> => {
  await keepOrderKey(tx, orderId);
  if (!await doneOrder(tx, orderId, payment)) {return;}
  console.error(JSON.stringify({ billingAlert: "TOSS_SUPERSEDED", companyId, referenceId: orderId }));
  await query(tx.deps.query,
    "INSERT INTO billing_alerts (id, company_id, kind, reference_id, detail, created_at) VALUES ($1, $2, 'TOSS_SUPERSEDED', $3, $4, $5) ON CONFLICT (kind, reference_id) DO UPDATE SET detail = EXCLUDED.detail, resolved_at = NULL",
    [crypto.randomUUID(), companyId, orderId, "paid toss plan order settled after a newer plan; refund " + payment.paymentKey, tx.now.toISOString()]);
};

// Every paid plan order settles here, so an older payment can never overwrite a newer plan. Returns false when superseded.
const settlePlan = async (ctx: Ctx, input: { companyId: string; plan: TossPlan; orderId: string; payment: TossPayment; start: Date; sealedKey: string | null }): Promise<boolean> => {
  let activated = false;
  await settle(ctx, input.companyId, async (tx) => {
    if (await newerPlanExists(tx, input.companyId, input.orderId)) {
      await supersede(tx, input.companyId, input.orderId, input.payment);
      return;
    }
    await activate(tx, input);
    activated = true;
  });
  return activated;
};

const settlePaid = async (ctx: Ctx, row: Row): Promise<boolean> => {
  const companyId = String(row.company_id);
  const orderId = String(row.order_id);
  const payment = { status: "DONE", paymentKey: String(row.payment_key), receiptUrl: typeof row.receipt_url === "string" ? row.receipt_url : null };
  if (row.kind === "TOPUP") {
    await settle(ctx, companyId, (tx) => creditTopup(tx, { companyId, orderId, payment, packs: Number(row.packs), amount: Number(row.amount) }));
    return true;
  }
  const plan = employerPlanOf(row.plan);
  if (!plan || row.period_start === null || row.period_start === undefined) {throw new Error("unsettleable toss order " + orderId);}
  const sealedKey = typeof row.billing_key_enc === "string" ? row.billing_key_enc : null;
  return settlePlan(ctx, { companyId, plan, orderId, payment, start: new Date(String(row.period_start)), sealedKey });
};

// An order whose charge outcome never reached us is looked up at Toss: paid settles it, absent or closed fails it.
// Returns false while Toss still reports it open, so the caller can flag an order that never converges.
const reconcile = async (ctx: Ctx, row: Row): Promise<boolean> => {
  const orderId = String(row.order_id);
  const found = await paymentByOrder(ctx, orderId);
  if (found?.status === "DONE") {
    if (!found.paymentKey) {return false;}
    await paidOrder(ctx, orderId, found);
    await settlePaid(ctx, { ...row, payment_key: found.paymentKey, receipt_url: found.receiptUrl });
    return true;
  }
  // A top-up still READY an hour on was never paid in the Toss window.
  const abandoned = !found || CLOSED_PAYMENT.has(found.status) || (row.kind === "TOPUP" && found.status === "READY");
  if (!abandoned) {return false;}
  if (!await failOrder(ctx, orderId) || row.kind !== "PLAN" || typeof row.billing_key_enc === "string") {return true;}
  const companyId = String(row.company_id);
  const bill = await one(ctx.deps.query, "SELECT plan, period_end, failures FROM toss_billing WHERE company_id = $1", [companyId]);
  // A renewal failure counts only while its period is still the current one.
  if (!bill || bill.plan === null || bill.plan === undefined || new Date(String(bill.period_end)) > new Date(String(row.period_start))) {return true;}
  await renewalFailed(ctx, companyId, Number(bill.failures));
  return true;
};

const stuckAlert = (ctx: Ctx, row: Row): Promise<QueryResult> => query(ctx.deps.query,
  "INSERT INTO billing_alerts (id, company_id, kind, reference_id, detail, created_at) VALUES ($1, $2, 'TOSS_STUCK', $3, $4, $5) ON CONFLICT (kind, reference_id) DO NOTHING",
  [crypto.randomUUID(), String(row.company_id), String(row.order_id), "toss order could not be settled for a day; the job skips it until resolved", ctx.now.toISOString()]);

const settleUnsettled = async (ctx: Ctx): Promise<void> => {
  const at = ctx.now.getTime();
  const rows = await query(ctx.deps.query,
    "SELECT order_id, company_id, kind, plan, packs, amount, payment_key, receipt_url, period_start, billing_key_enc, created_at FROM toss_orders o WHERE status = 'PENDING' AND (payment_key IS NOT NULL OR created_at < CASE kind WHEN 'PLAN' THEN $1::timestamptz ELSE $2::timestamptz END) AND NOT EXISTS (SELECT 1 FROM billing_alerts a WHERE a.kind = 'TOSS_STUCK' AND a.reference_id = o.order_id::text AND a.resolved_at IS NULL) ORDER BY checked_at NULLS FIRST, created_at LIMIT " + RENEW_BATCH,
    [new Date(at - PLAN_LOOKUP_AFTER_MS).toISOString(), new Date(at - TOPUP_LOOKUP_AFTER_MS).toISOString()]);
  for (const row of rows.rows) {
    let settled = false;
    try {
      // Least recently checked first, so orders that stay open rotate through the batch instead of starving newer ones.
      await query(ctx.deps.query, "UPDATE toss_orders SET checked_at = $2 WHERE order_id = $1", [String(row.order_id), ctx.now.toISOString()]);
      settled = await (row.payment_key === null || row.payment_key === undefined ? reconcile(ctx, row) : settlePaid(ctx, row).then(() => true));
    } catch {
      console.error(JSON.stringify({ tossSettleError: String(row.order_id) }));
    }
    // An open alert takes the order out of the batch until an operator resolves it.
    if (!settled && new Date(String(row.created_at)).getTime() < at - STUCK_AFTER_MS) {
      await stuckAlert(ctx, row).catch(() => console.error(JSON.stringify({ tossStuckAlertError: String(row.order_id) })));
    }
  }
};

export const runTossRenewals = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  if (!ctx.env.TOSS_SECRET_KEY) {return data(200, { renewed: 0, failed: 0, dropped: 0 }, ctx.rid);}
  await settleUnsettled(ctx);
  const rows = await query(ctx.deps.query,
    `SELECT company_id, customer_key, billing_key_enc, plan, period_end, canceled_at, failures FROM toss_billing WHERE next_charge_at <= $1 AND plan IS NOT NULL AND NOT (billing_key_enc IS NOT NULL AND ${LEAVING}) ORDER BY next_charge_at LIMIT ${RENEW_BATCH}`,
    [ctx.now.toISOString()]);
  const tally = { renewed: 0, failed: 0, dropped: 0 };
  for (const row of rows.rows) {
    try {
      const outcome = await renewOne(ctx, {
        companyId: String(row.company_id),
        customerKey: String(row.customer_key),
        sealedKey: (row.billing_key_enc === null || row.billing_key_enc === undefined) ? null : String(row.billing_key_enc),
        plan: employerPlanOf(row.plan),
        periodEnd: new Date(String(row.period_end)),
        canceled: (row.canceled_at !== null && row.canceled_at !== undefined),
        failures: Number(row.failures),
      });
      if (outcome !== "skipped") {tally[outcome] += 1;}
    } catch {
      console.error(JSON.stringify({ tossRenewalError: String(row.company_id) }));
    }
  }
  await endBillingKeys(ctx).catch(() => console.error(JSON.stringify({ tossKeyDeleteError: "batch" })));
  return data(200, tally, ctx.rid);
};

export const dispatchToss = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === "/api/v1/billing/toss/billing-auth") {return billingAuth(ctx);}
  if (path === "/api/v1/billing/toss/billing-confirm") {return billingConfirm(ctx);}
  if (path === "/api/v1/billing/toss/topup") {return tossTopup(ctx);}
  if (path === "/api/v1/billing/toss/topup-confirm") {return tossTopupConfirm(ctx);}
  if (path === "/api/v1/billing/toss/cancel") {return tossCancel(ctx);}
  return null;
};
