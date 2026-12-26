import { currentStore, grantMicro, grantStorePeriod, lockOwner, storeCutoff, storeExpiry, topupMicro } from "../billing/credits.ts";
import { googlePlayPubsub } from '../billing/stores.ts';
import { recordOpsAlert } from "./routine-outcomes.ts";
import type { StoreReceipts } from '../billing/stores.ts';
import { one, query } from '../db.ts';
import type { Query } from '../db.ts';
import { HttpError, data } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { inTransactionOf, userLedger, appOf, productKind, sandboxAllowed, storePort, END_STORE_PLAN, SET_PLAN, requireKind, lockUser, storeNote } from "./billing.ts";
import type { IapApp } from "./billing.ts";

// The app stores' purchases: verifying a receipt, and the notices Apple and Google send.

const ANY_APP: Array<IapApp> = ["PUSH", "BOT"];

// A store transaction belongs to the first account that verifies it; replaying it from another account is refused.
// A test subscription remembers the granted plan it covers: from a row still active, else the account's own when it has no such row.
const CLAIM_PURCHASE = "WITH before AS (SELECT * FROM (SELECT plan_before AS plan, period_ends_before AS ends, 1 AS rank FROM iap_subscriptions WHERE user_id = $2 AND status = 'ACTIVE' UNION ALL SELECT NULLIF(plan, 'FREE'), period_ends_at, 2 FROM users WHERE id = $2) b WHERE $8::boolean AND $7::text = 'ACTIVE' ORDER BY rank, plan NULLS LAST LIMIT 1) INSERT INTO iap_subscriptions (id, user_id, platform, original_transaction_id, product_id, expires_at, status, sandbox, bundle_id, plan_before, period_ends_before) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, (SELECT plan FROM before), (SELECT ends FROM before WHERE plan IS NOT NULL)) ON CONFLICT (original_transaction_id) DO UPDATE SET product_id = EXCLUDED.product_id, bundle_id = COALESCE(EXCLUDED.bundle_id, iap_subscriptions.bundle_id), expires_at = EXCLUDED.expires_at, status = CASE WHEN iap_subscriptions.status = 'REPLACED' THEN iap_subscriptions.status ELSE EXCLUDED.status END, platform = EXCLUDED.platform, sandbox = EXCLUDED.sandbox WHERE iap_subscriptions.user_id = EXCLUDED.user_id RETURNING user_id, status";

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

const PURCHASE_ROW = "SELECT user_id, expires_at FROM iap_subscriptions WHERE original_transaction_id = $1";

const MOVE_PURCHASE = "UPDATE iap_subscriptions SET user_id = $2, detached_at = NULL WHERE original_transaction_id = $1";

const FORGET_PLAN = "UPDATE iap_subscriptions SET plan_before = NULL, period_ends_before = NULL WHERE original_transaction_id = $1";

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
  if (owner && (await currentStore(q, owner, ctx.now))?.live !== true) {await query(q, END_STORE_PLAN, [owner, storeCutoff(ctx.now), null, true, receipt.originalTransactionId]);}
  // What the former owner was granted does not go with the purchase.
  await query(q, FORGET_PLAN, [receipt.originalTransactionId]);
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
  if (receipt.sandbox === true && !await sandboxAllowed(ctx, ctx.user.id)) {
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
  if (note.sandbox === true && !await sandboxAllowed(ctx, named ?? "")) {return null;}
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
  if (note.sandbox === true && !await sandboxAllowed(ctx, named ?? "")) {return false;}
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
