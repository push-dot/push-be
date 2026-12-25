import { HttpError } from "../http.ts";
import type { CoreEnv } from "../types.ts";
import { invalidSignature, jsonOf, bytesOf, isJsonObject, notConfigured, readStore } from "./stores-shared.ts";
import type { JsonObject } from "./stores-shared.ts";
import { jwsParts, exactBytes, b64url, importSigningKey, signedJwt } from "./stores-jws.ts";

const bearerToken = (authorization: string | null): string => {
  const match = /^Bearer\s+(\S+)/i.exec((authorization ?? "").trim());
  if (!match?.[1]) {throw invalidSignature();}
  return match[1];
};

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISS = "https://accounts.google.com";

type CachedJwks = { byKid: Map<string, JsonWebKey>; expiresAt: number };
let jwksCache: CachedJwks | null = null;

type PlayToken = { id: string; token: string; expiresAt: number };
let playToken: PlayToken | null = null;

const MIN_JWKS_TTL_MS = 3_600_000;
// A key Google revoked must stop verifying even while the certs endpoint stays down.
const MAX_JWKS_STALE_MS = 86_400_000;

const maxAgeMs = (header: string | null): number => {
  const match = /max-age=(\d+)/i.exec(header ?? "");
  const seconds = match ? Number(match[1]) : 0;
  return Number.isFinite(seconds) ? Math.max(seconds * 1000, MIN_JWKS_TTL_MS) : MIN_JWKS_TTL_MS;
};

const jwsHeader = (token: string): JsonObject => {
  const parts = jwsParts(token.trim());
  if (!parts) {throw invalidSignature();}
  try {
    return jsonOf(bytesOf(parts[0]));
  } catch {
    throw invalidSignature();
  }
};

const verifyWithKey = async (token: string, key: CryptoKey, alg: "ES256" | "RS256"): Promise<JsonObject> => {
  const parts = jwsParts(token.trim());
  if (!parts) {throw invalidSignature();}
  const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  let ok: boolean;
  try {
    ok = await crypto.subtle.verify(
      alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" },
      key,
      exactBytes(bytesOf(parts[2])),
      data,
    );
  } catch {
    ok = false;
  }
  if (!ok) {throw invalidSignature();}
  try {
    return jsonOf(bytesOf(parts[1]));
  } catch {
    throw invalidSignature();
  }
};

const importJwk = async (jwk: JsonWebKey): Promise<CryptoKey> => {
  try {
    return await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch {
    throw invalidSignature();
  }
};

const fetchJwks = async (fetchImpl: typeof fetch, now: Date): Promise<Map<string, JsonWebKey>> => {
  let res: Response;
  try {
    res = await fetchImpl(GOOGLE_CERTS_URL);
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "store request failed");
  }
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "store request failed");}
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "store request failed");
  }
  const keys = isJsonObject(body) ? body.keys : null;
  if (!Array.isArray(keys)) {throw new HttpError(502, "PROVIDER_ERROR", "store request failed");}
  const byKid = new Map<string, JsonWebKey>();
  for (const item of keys) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {continue;}
    const jwk: JsonWebKey & { kid?: string } = item;
    if (typeof jwk.kid === "string" && jwk.kid) {byKid.set(jwk.kid, jwk);}
  }
  jwksCache = { byKid, expiresAt: now.getTime() + maxAgeMs(res.headers.get("cache-control")) };
  return byKid;
};

const googleJwk = async (fetchImpl: typeof fetch, now: Date, kid: string): Promise<JsonWebKey> => {
  const known = jwksCache?.byKid.get(kid);
  if (known && jwksCache && jwksCache.expiresAt > now.getTime()) {return known;}
  let keys: Map<string, JsonWebKey>;
  try {
    keys = await fetchJwks(fetchImpl, now);
  } catch (error) {
    if (known && jwksCache && now.getTime() - jwksCache.expiresAt <= MAX_JWKS_STALE_MS) {return known;}
    throw error;
  }
  const key = keys.get(kid);
  if (!key) {throw invalidSignature();}
  return key;
};

export const verifyGoogleOidc = async (env: CoreEnv, fetchImpl: typeof fetch, authorization: string | null, now: Date): Promise<void> => {
  const token = bearerToken(authorization);
  // Any Google service account can mint a token for any audience, so the sender is the check that names Pub/Sub's.
  const sender = env.GOOGLE_OIDC_EMAIL?.trim();
  if (!env.GOOGLE_OIDC_AUDIENCE || !sender) {throw notConfigured("google oidc is not configured");}
  const header = jwsHeader(token);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {throw invalidSignature();}
  const claims = await verifyWithKey(token, await importJwk(await googleJwk(fetchImpl, now, header.kid)), "RS256");
  if (claims.iss !== GOOGLE_ISS || claims.aud !== env.GOOGLE_OIDC_AUDIENCE) {throw invalidSignature();}
  if (claims.email !== sender || claims.email_verified !== true) {throw invalidSignature();}
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= now.getTime()) {throw invalidSignature();}
};

// Google RTDN codes (developer.android.com/google/play/billing/rtdn-reference). One-time 2 is ONE_TIME_PRODUCT_CANCELED, a pending
// purchase that never paid, so nothing to take back; a paid one-time refund comes as voidedPurchaseNotification.
export const googleType = (value: unknown, consumable: boolean): string => {
  const code = typeof value === "number" ? value : Number(value);
  if (consumable) {return code === 1 ? "PURCHASE" : code === 2 ? "CANCELED" : String(value ?? "");}
  if (code === 2) {return "RENEWAL";}
  if (code === 4 || code === 1) {return "PURCHASE";}
  if (code === 12) {return "REFUND";}
  if (code === 13) {return "EXPIRED";}
  return String(value ?? "");
};

const keyId = async (email: string, privateKey: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${email}\n${privateKey}`)));
  return b64url(digest);
};

export const googleAccessToken = async (env: CoreEnv, fetchImpl: typeof fetch, now: Date, signal?: AbortSignal): Promise<string> => {
  const raw = env.GOOGLE_PLAY_KEY?.trim() ?? "";
  if (!raw.startsWith("{")) {throw notConfigured("google play is not configured");}
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw notConfigured("google play is not configured");
  }
  const parsed: JsonObject = isJsonObject(json) ? json : {};
  if (typeof parsed.client_email !== "string" || typeof parsed.private_key !== "string") {
    throw notConfigured("google play is not configured");
  }
  const id = await keyId(parsed.client_email, parsed.private_key);
  if (playToken && playToken.id === id && playToken.expiresAt > now.getTime()) {return playToken.token;}
  const key = await importSigningKey(parsed.private_key, "RS256");
  const iat = Math.floor(now.getTime() / 1000);
  const assertion = await signedJwt(
    { alg: "RS256", typ: "JWT" },
    {
      iss: parsed.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp: iat + 3600,
    },
    key,
    "RS256",
  );
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal,
  });
  const body = await readStore(res);
  if (typeof body.access_token !== "string" || !body.access_token) {throw new HttpError(502, "PROVIDER_ERROR", "store request failed");}
  const ttl = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
  playToken = { id, token: body.access_token, expiresAt: now.getTime() + ttl * 1000 };
  return body.access_token;
};
