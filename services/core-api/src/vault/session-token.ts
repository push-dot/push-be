/**
 * J-38/Y-22: a browser session token. It binds the user, the browser session, a 15 minute
 * expiry and a key id, and a heartbeat renews it. There is no non-expiring token: a token
 * without a valid future `exp` is refused.
 */

import { isJsonObject } from "../json.ts";

export const SESSION_TOKEN_TTL_MS = 15 * 60 * 1000;
export const SESSION_TOKEN_TTL_S = SESSION_TOKEN_TTL_MS / 1000;

export type SessionKey = { kid: string; secret: string };
export type SessionKeyring = string | Record<string, string> | ReadonlyArray<SessionKey>;

export type SessionClaims = {
  userId: string;
  sessionId: string;
  kid: string;
  /** Expiry in milliseconds since the epoch. */
  expiresAt: number;
  /** Expiry in seconds since the epoch, as carried in the token. */
  exp: number;
  user_id: string;
  session_id: string;
};

export type SessionTokenInput = {
  userId: string;
  sessionId: string;
  kid: string;
  secret?: string;
  keys?: SessionKeyring;
  now?: Date;
  ttlMs?: number;
};

export class SessionTokenError extends Error {
  code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

const bytesToB64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) {bin += String.fromCharCode(byte);}
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

const b64urlToBytes = (value: string): Uint8Array => {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  const bin = atob(value.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {out[i] = bin.charCodeAt(i);}
  return out;
};

const hmac = async (secret: string, message: string): Promise<Uint8Array> => {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {return false;}
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {diff |= a[i] ^ b[i];}
  return diff === 0;
};

const isKeyList = (keys: SessionKeyring): keys is ReadonlyArray<SessionKey> => Array.isArray(keys);

const secretFor = (keys: SessionKeyring, kid: string): string | null => {
  if (typeof keys === "string") {return keys;}
  if (isKeyList(keys)) {
    const found = keys.find((item) => item.kid === kid);
    return found ? found.secret : null;
  }
  const value = keys[kid];
  return typeof value === "string" ? value : null;
};

export const issueSessionToken = async (input: SessionTokenInput): Promise<string> => {
  const secret = input.secret ?? (input.keys ? secretFor(input.keys, input.kid) : null);
  if (!secret) {throw new SessionTokenError("UNKNOWN_KID");}
  const now = input.now ?? new Date();
  const exp = Math.floor(now.getTime() / 1000) + Math.floor((input.ttlMs ?? SESSION_TOKEN_TTL_MS) / 1000);
  const payload = {
    v: 1,
    user_id: input.userId,
    session_id: input.sessionId,
    exp,
    kid: input.kid,
  };
  const body = bytesToB64url(enc.encode(JSON.stringify(payload)));
  const signature = bytesToB64url(await hmac(secret, body));
  return `${body}.${signature}`;
};

export const verifySessionToken = async (
  token: string,
  keys: SessionKeyring,
  now: Date = new Date(),
): Promise<SessionClaims> => {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {throw new SessionTokenError("MALFORMED");}
  let payload: unknown;
  try {
    payload = JSON.parse(dec.decode(b64urlToBytes(parts[0])));
  } catch {
    throw new SessionTokenError("MALFORMED");
  }
  if (!isJsonObject(payload)) {throw new SessionTokenError("MALFORMED");}
  const kid = payload.kid;
  const userId = payload.user_id;
  const sessionId = payload.session_id;
  const exp = payload.exp;
  // A token without an expiry is exactly the old non-expiring kind this replaces.
  if (typeof kid !== "string" || typeof userId !== "string" || typeof sessionId !== "string"
      || typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new SessionTokenError("MALFORMED");
  }
  const secret = secretFor(keys, kid);
  if (!secret) {throw new SessionTokenError("UNKNOWN_KID");}
  const expected = await hmac(secret, parts[0]);
  let presented: Uint8Array;
  try {
    presented = b64urlToBytes(parts[1]);
  } catch {
    throw new SessionTokenError("BAD_SIGNATURE");
  }
  if (!sameBytes(expected, presented)) {throw new SessionTokenError("BAD_SIGNATURE");}
  if (exp * 1000 <= now.getTime()) {throw new SessionTokenError("EXPIRED");}
  return {
    userId,
    sessionId,
    kid,
    exp,
    expiresAt: exp * 1000,
    user_id: userId,
    session_id: sessionId,
  };
};

/** A heartbeat: the same user and session get a fresh 15 minutes. An expired token cannot renew. */
export const renewSessionToken = async (
  token: string,
  keys: SessionKeyring,
  now: Date = new Date(),
  ttlMs: number = SESSION_TOKEN_TTL_MS,
): Promise<string> => {
  const claims = await verifySessionToken(token, keys, now);
  const secret = secretFor(keys, claims.kid);
  if (!secret) {throw new SessionTokenError("UNKNOWN_KID");}
  return issueSessionToken({
    userId: claims.userId,
    sessionId: claims.sessionId,
    kid: claims.kid,
    secret,
    now,
    ttlMs,
  });
};

export const createSessionToken = issueSessionToken;
export const issueBrowserSessionToken = issueSessionToken;
export const verifyBrowserSessionToken = verifySessionToken;
export const renewBrowserSessionToken = renewSessionToken;
export const renewOnHeartbeat = renewSessionToken;