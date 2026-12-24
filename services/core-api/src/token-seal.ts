import { base64ToBytes, bytesToBase64, decryptAes, encryptAes, masterKey } from "./crypto.ts";
import { HttpError } from "./http.ts";
import type { Ctx } from "./types.ts";

const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);

/** The token cipher. Callers check their own provider credentials first. */
export const cipher = async (ctx: Ctx): Promise<CryptoKey> => {
  if (!ctx.env.TOKEN_ENCRYPTION_KEY) {throw notConfigured("token encryption is not configured");}
  return masterKey(ctx.env.TOKEN_ENCRYPTION_KEY);
};

export const seal = async (key: CryptoKey, text: string, userId: string, purpose: string): Promise<{ ct: string; nonce: string }> => {
  const out = await encryptAes(key, text, userId, purpose);
  return { ct: bytesToBase64(out.ciphertext), nonce: bytesToBase64(out.nonce) };
};

export const open = (key: CryptoKey, ct: unknown, nonce: unknown, userId: string, purpose: string): Promise<string> =>
  decryptAes(key, base64ToBytes(String(ct).replaceAll(/\s+/g, "")), base64ToBytes(String(nonce).replaceAll(/\s+/g, "")), userId, purpose);