import type { HttpError } from "../http.ts";
import type { CoreEnv } from "../types.ts";
import { APPLE_ROOT_G3_PEM } from "./apple-root-g3.ts";
import { invalidSignature, isJsonObject, notConfigured, invalidPurchase, readStore } from "./stores-shared.ts";
import type { JsonObject } from "./stores-shared.ts";
import { jwsParts, importSigningKey, signedJwt, appleVerified } from "./stores-jws.ts";

export const appleRootPem = (env: CoreEnv): string => env.APPLE_ROOT_PEM?.trim() || APPLE_ROOT_G3_PEM;

const appleSide = (environment: unknown): "Sandbox" | "Production" => environment === "Sandbox" ? "Sandbox" : "Production";

const appleHost = (environment: unknown): string => appleSide(environment) === "Sandbox"
  ? "https://api.storekit-sandbox.itunes.apple.com"
  : "https://api.storekit.itunes.apple.com";

export const appleToken = (body: string): string => {
  const text = body.trim();
  if (text.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalidSignature();
    }
    const signedPayload = isJsonObject(parsed) ? parsed.signedPayload : undefined;
    if (typeof signedPayload !== "string" || !jwsParts(signedPayload.trim())) {throw invalidSignature();}
    return signedPayload.trim();
  }
  if (!jwsParts(text)) {throw invalidSignature();}
  return text;
};

export const appleBundles = (env: CoreEnv): Array<string> => [env.APPLE_BUNDLE_ID, env.APPLE_BOT_BUNDLE_ID].filter((id): id is string => Boolean(id));

// An app needs its bundle and its products together; one without the other would turn a real purchase into "not valid".
// Only the receipt's own app is checked, so a deploy with one app configured keeps serving that app.
const appleApps = (env: CoreEnv): Array<{ bundle: string | undefined; products: boolean }> => [
  { bundle: env.APPLE_BUNDLE_ID, products: Boolean(env.IAP_PRODUCT_PRO || env.IAP_PRODUCT_ULTRA || env.IAP_PRODUCT_TOPUP) },
  { bundle: env.APPLE_BOT_BUNDLE_ID, products: Boolean(env.IAP_BOT_PRODUCT_PRO || env.IAP_BOT_PRODUCT_ULTRA || env.IAP_BOT_PRODUCT_TOPUP) },
];

export const appleBundleOf = (env: CoreEnv, value: unknown, refuse: () => HttpError): string => {
  const bundles = appleBundles(env);
  if (!bundles.length) {throw notConfigured("app store is not configured");}
  const bundleId = typeof value === "string" ? value : "";
  const apps = appleApps(env);
  const own = apps.find((app) => app.bundle && app.bundle === bundleId);
  if (own) {
    if (!own.products) {throw notConfigured("iap bundles and products do not match");}
    return bundleId;
  }
  // An unknown bundle may be the app whose bundle is missing here: products without a bundle.
  if (apps.some((app) => !app.bundle && app.products)) {throw notConfigured("iap bundles and products do not match");}
  throw refuse();
};

const appleApiJwt = async (env: CoreEnv, now: Date, bundleId: string): Promise<string> => {
  const keyPem = env.APPLE_IAP_KEY?.trim() ?? "";
  const keyId = env.APPLE_IAP_KEY_ID?.trim() ?? "";
  const issuer = env.APPLE_ISSUER_ID?.trim() ?? "";
  if (!keyPem || !keyId || !issuer) {throw notConfigured("app store is not configured");}
  const key = await importSigningKey(keyPem, "ES256");
  const iat = Math.floor(now.getTime() / 1000);
  return signedJwt(
    { alg: "ES256", kid: keyId, typ: "JWT" },
    { iss: issuer, iat, exp: iat + 900, aud: "appstoreconnect-v1", bid: bundleId },
    key,
    "ES256",
  );
};

export const confirmApple = async (
  env: CoreEnv,
  fetchImpl: typeof fetch,
  now: Date,
  payload: JsonObject,
  bundleId: string,
): Promise<JsonObject> => {
  const transactionId = String(payload.transactionId ?? payload.originalTransactionId ?? "");
  if (!transactionId) {throw invalidPurchase();}
  const res = await fetchImpl(`${appleHost(payload.environment)}/inApps/v1/transactions/${encodeURIComponent(transactionId)}`, {
    headers: { authorization: "Bearer " + await appleApiJwt(env, now, bundleId) },
  });
  const body = await readStore(res);
  if (typeof body.signedTransactionInfo !== "string" || !body.signedTransactionInfo) {throw invalidPurchase();}
  const confirmed = (await appleVerified(body.signedTransactionInfo, appleRootPem(env), now)).payload;
  if (appleSide(confirmed.environment) !== appleSide(payload.environment)) {throw invalidPurchase();}
  return confirmed;
};
