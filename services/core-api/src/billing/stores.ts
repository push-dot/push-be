import { outside } from "../outside.ts";
import type { CoreEnv } from "../types.ts";
import { errorForLog } from "../error-log.ts";
import { notConfigured, invalidPurchase, isJsonObject, invalidSignature, bytesOf, readStore } from "./stores-shared.ts";
import type { JsonObject } from "./stores-shared.ts";
import { appleBundles, appleRootPem, appleBundleOf, confirmApple, appleToken } from "./stores-apple.ts";
import { appleVerified, verifyJws, jwsParts } from "./stores-jws.ts";
import { googleAccessToken, verifyGoogleOidc, googleType } from "./stores-google.ts";

export interface StoreReceipts {
  verifyApple(signedTransaction: string): Promise<{ productId: string; originalTransactionId: string; bundleId?: string; expiresAt: string | null; consumable: boolean; sandbox?: boolean; superseded?: boolean; accountToken?: string }>;
  verifyGoogle(purchaseToken: string, productId: string, subscription: boolean, signal?: AbortSignal): Promise<{ productId: string; originalTransactionId: string; bundleId?: string; expiresAt: string | null; consumable: boolean; sandbox?: boolean; linkedPurchaseToken?: string; deferredProductId?: string; grace?: boolean }>;
  googleLinkedToken(purchaseToken: string): Promise<string | undefined>;
  decodeAppleNotification(body: string): Promise<{ notificationType: string; subtype?: string; originalTransactionId: string; productId: string; bundleId?: string; expiresAt: string | null; sandbox?: boolean; accountToken?: string }>;
  decodeGoogleNotification(body: unknown, authorization: string | null): Promise<{ notificationType: string; purchaseToken: string; productId: string; expiresAt: string | null }>;
}

const LIVE_SUBSCRIPTION = new Set(["SUBSCRIPTION_STATE_ACTIVE", "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"]);

/** The account the app wrote into the purchase. Anything but a UUID counts as none. */
const accountTokenOf = (value: unknown): string | undefined =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : undefined;

const expiresOf = (value: unknown): string | null => {
  if ((value === null || value === undefined) || value === "") {return null;}
  if (typeof value === "number") {return new Date(value).toISOString();}
  const text = String(value);
  if (/^\d+$/.test(text)) {return new Date(Number(text)).toISOString();}
  return text;
};

export const googlePlayPubsub = (body: unknown): JsonObject | null => {
  if (!isJsonObject(body)) {return null;}
  const message = body.message;
  if (!isJsonObject(message)) {return null;}
  const data = message.data;
  if (typeof data !== "string" || !data.trim()) {return null;}
  if (jwsParts(data.trim())) {return null;}
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(bytesOf(data)).trim();
  } catch {
    throw invalidSignature();
  }
  if (!decoded || jwsParts(decoded)) {return null;}
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    throw invalidSignature();
  }
  if (!isJsonObject(parsed)) {throw invalidSignature();}
  return parsed;
};

const playApp = (pkg: string): string => "https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + encodeURIComponent(pkg);

const linkedOf = (body: JsonObject): string | undefined =>
  typeof body.linkedPurchaseToken === "string" && body.linkedPurchaseToken ? body.linkedPurchaseToken : undefined;

const deferredOf = (item: JsonObject): string => isJsonObject(item.deferredItemReplacement) ? String(item.deferredItemReplacement.productId ?? "") : "";

/** Every call to Apple and Google Play has a time limit and fails as PROVIDER_ERROR. */
export const createStoreReceipts = (env: CoreEnv, fetchImpl: typeof fetch, now: Date): StoreReceipts =>
  receiptsOver(env, outside(fetchImpl, "store"), now);

const receiptsOver = (env: CoreEnv, fetchImpl: typeof fetch, now: Date): StoreReceipts => ({
  verifyApple: async (signedTransaction) => {
    if (!appleBundles(env).length) {throw notConfigured("app store is not configured");}
    const { payload } = await appleVerified(signedTransaction, appleRootPem(env), now);
    const bundleId = appleBundleOf(env, payload.bundleId, invalidPurchase);
    if (payload.revocationDate !== null && payload.revocationDate !== undefined) {throw invalidPurchase();}
    const originalTransactionId = String(payload.originalTransactionId ?? "");
    if (!originalTransactionId) {throw invalidPurchase();}
    const confirmed = await confirmApple(env, fetchImpl, now, payload, bundleId);
    if (String(confirmed.originalTransactionId ?? "") !== originalTransactionId) {throw invalidPurchase();}
    if (String(confirmed.productId ?? "") !== String(payload.productId ?? "")) {throw invalidPurchase();}
    if (confirmed.bundleId !== bundleId || (confirmed.revocationDate !== null && confirmed.revocationDate !== undefined)) {throw invalidPurchase();}
    return {
      productId: String(confirmed.productId ?? ""),
      originalTransactionId,
      bundleId,
      expiresAt: expiresOf(confirmed.expiresDate),
      consumable: confirmed.type === "Consumable",
      sandbox: confirmed.environment === "Sandbox",
      superseded: confirmed.isUpgraded === true,
      accountToken: accountTokenOf(confirmed.appAccountToken),
    };
  },
  verifyGoogle: async (purchaseToken, productId, subscription, signal) => {
    if (!env.GOOGLE_PLAY_KEY || !env.GOOGLE_PLAY_PACKAGE) {throw notConfigured("google play is not configured");}
    const accessToken = await googleAccessToken(env, fetchImpl, now, signal);
    const app = playApp(env.GOOGLE_PLAY_PACKAGE);
    const url = subscription
      ? app + "/purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken)
      : app + "/purchases/products/" + encodeURIComponent(productId) + "/tokens/" + encodeURIComponent(purchaseToken);
    const res = await fetchImpl(url, { headers: { authorization: "Bearer " + accessToken }, signal });
    const body = await readStore(res);
    if (!subscription) {
      if (body.purchaseState !== 0) {throw invalidPurchase();}
      return { productId, originalTransactionId: purchaseToken, bundleId: env.GOOGLE_PLAY_PACKAGE, expiresAt: null, consumable: true, sandbox: body.purchaseType === 0 };
    }
    if (!LIVE_SUBSCRIPTION.has(String(body.subscriptionState ?? ""))) {throw invalidPurchase();}
    const lines = (Array.isArray(body.lineItems) ? body.lineItems : []).filter(isJsonObject);
    const deferred = lines.map(deferredOf).find(Boolean);
    const line = lines.find((item) => isJsonObject(item.deferredItemReplacement))
      ?? lines.find((item) => String(item.productId ?? "") === productId) ?? lines[0];
    return {
      productId: String(line?.productId ?? ""),
      originalTransactionId: purchaseToken,
      bundleId: env.GOOGLE_PLAY_PACKAGE,
      expiresAt: expiresOf(line?.expiryTime),
      consumable: false,
      sandbox: body.testPurchase !== null && body.testPurchase !== undefined,
      linkedPurchaseToken: linkedOf(body),
      deferredProductId: deferred,
      grace: body.subscriptionState === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    };
  },
  googleLinkedToken: async (purchaseToken) => {
    if (!env.GOOGLE_PLAY_KEY || !env.GOOGLE_PLAY_PACKAGE) {throw notConfigured("google play is not configured");}
    const accessToken = await googleAccessToken(env, fetchImpl, now);
    const res = await fetchImpl(playApp(env.GOOGLE_PLAY_PACKAGE) + "/purchases/subscriptionsv2/tokens/" + encodeURIComponent(purchaseToken),
      { headers: { authorization: "Bearer " + accessToken } }).catch((error: unknown) => { console.error(`google linked purchase not read: ${errorForLog(error)}`); return null; });
    if (!res?.ok) {return undefined;}
    const body: unknown = await res.json().catch(() => null);
    return isJsonObject(body) ? linkedOf(body) : undefined;
  },
  decodeAppleNotification: async (body) => {
    const verified = await appleVerified(appleToken(body), appleRootPem(env), now);
    const payload = verified.payload;
    const data = isJsonObject(payload.data) ? payload.data : {};
    const bundleId = appleBundleOf(env, data.bundleId, invalidSignature);
    const signed = typeof data.signedTransactionInfo === "string"
      ? await verifyJws(data.signedTransactionInfo, verified.leaf, invalidSignature)
      : payload;
    return {
      notificationType: String(payload.notificationType ?? ""),
      subtype: String(payload.subtype ?? ""),
      originalTransactionId: String(signed.originalTransactionId ?? ""),
      productId: String(signed.productId ?? ""),
      bundleId,
      expiresAt: expiresOf(signed.expiresDate ?? signed.expiresAt),
      sandbox: (signed.environment ?? data.environment) === "Sandbox",
      accountToken: accountTokenOf(signed.appAccountToken),
    };
  },
  decodeGoogleNotification: async (body, authorization) => {
    await verifyGoogleOidc(env, fetchImpl, authorization, now);
    const pushed = googlePlayPubsub(body);
    if (!pushed) {throw invalidSignature();}
    const packageName = typeof pushed.packageName === "string" ? pushed.packageName : "";
    if (env.GOOGLE_PLAY_PACKAGE && packageName && packageName !== env.GOOGLE_PLAY_PACKAGE) {throw invalidPurchase();}
    const sub = isJsonObject(pushed.subscriptionNotification) ? pushed.subscriptionNotification : null;
    const oneTime = isJsonObject(pushed.oneTimeProductNotification) ? pushed.oneTimeProductNotification : null;
    const voided = isJsonObject(pushed.voidedPurchaseNotification) ? pushed.voidedPurchaseNotification : null;
    if (voided) {
      // productType 2 is a one-time purchase (a top-up). A voided subscription order keeps its access until Google sends
      // SUBSCRIPTION_REVOKED (12), which is the REFUND above. shortcut: a quantity-based partial refund (refundType 2) takes the
      // whole pack back; top-ups are sold one per purchase until multi-quantity is turned on.
      return {
        notificationType: Number(voided.productType) === 2 ? "REFUND" : "VOIDED_SUBSCRIPTION",
        purchaseToken: String(voided.purchaseToken ?? ""),
        productId: "",
        expiresAt: null,
      };
    }
    const note = sub ?? oneTime ?? {};
    return {
      notificationType: googleType(note.notificationType, Boolean(oneTime)),
      purchaseToken: String(note.purchaseToken ?? ""),
      productId: String(note.subscriptionId ?? note.sku ?? ""),
      expiresAt: null,
    };
  },
});
