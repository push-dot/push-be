/**
 * Envelope encryption for the vault. Each user has one random 32-byte data key, wrapped with the Worker
 * secret VAULT_MASTER_KEY (not TOKEN_ENCRYPTION_KEY). Each secret is encrypted with that user's data key.
 *   wrap AAD:   "<userId>|vault-key|v<version>"
 *   secret AAD: "<userId>|<secretId>|<kind>|<domain>"
 * A value is never logged, never put in an error and never returned except by the reveal route.
 */

import { one } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError } from "../http.ts";
import { base64ToBytes, bytesToBase64, masterKey } from "../crypto.ts";
import type { JsonObject } from "../json.ts";

export const KEY_VERSION = 1;

export type SecretFields = Record<string, string>;
export type Sealed = { ciphertext: string; nonce: string; keyVersion: number };

const asBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const enc = new TextEncoder();

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const seal = async (key: CryptoKey, plain: Uint8Array, aad: string): Promise<{ ciphertext: Uint8Array; nonce: Uint8Array }> => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv: asBuffer(nonce), additionalData: asBuffer(enc.encode(aad)) }, key, asBuffer(plain));
  return { ciphertext: new Uint8Array(out), nonce };
};

const open = async (key: CryptoKey, ciphertext: Uint8Array, nonce: Uint8Array, aad: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: asBuffer(nonce), additionalData: asBuffer(enc.encode(aad)) }, key, asBuffer(ciphertext)));

export const keyAad = (userId: string, version: number): string => `${userId}|vault-key|v${version}`;

export const secretAad = (userId: string, secretId: string, kind: string, domain: string | null): string =>
  `${userId}|${secretId}|${kind}|${domain ?? ""}`;

export const siteSessionAad = (userId: string, domain: string): string => `${userId}|site-session|${domain}`;

const master = async (raw: string | undefined): Promise<CryptoKey> => {
  if (!raw || !raw.trim()) {throw new HttpError(503, "NOT_CONFIGURED", "the vault is not configured");}
  return masterKey(raw.trim());
};

const importData = (raw: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", asBuffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);

const KEY_ROW = "SELECT encode(wrapped_key, 'base64') AS wrapped_key, encode(nonce, 'base64') AS nonce, key_version FROM vault_keys WHERE user_id = $1";

const unwrap = async (masterRaw: string | undefined, userId: string, row: Row): Promise<CryptoKey> => {
  const version = Number(row.key_version);
  const wrapper = await master(masterRaw);
  try {
    const raw = await open(wrapper, base64ToBytes(String(row.wrapped_key)), base64ToBytes(String(row.nonce)), keyAad(userId, version));
    return await importData(raw);
  } catch {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
};

/** The user's data key. With create, a user without one gets a new key; two first calls meet on the primary key. */
export const dataKeyOf = async (run: Query, masterRaw: string | undefined, userId: string, create: boolean): Promise<{ key: CryptoKey; version: number } | null> => {
  let row = await one(run, KEY_ROW, [userId]);
  if (!row) {
    if (!create) {return null;}
    const wrapper = await master(masterRaw);
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await seal(wrapper, raw, keyAad(userId, KEY_VERSION));
    await one(run,
      "INSERT INTO vault_keys (user_id, wrapped_key, nonce, key_version) VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), $4) ON CONFLICT (user_id) DO NOTHING RETURNING user_id",
      [userId, bytesToBase64(wrapped.ciphertext), bytesToBase64(wrapped.nonce), KEY_VERSION]);
    row = await one(run, KEY_ROW, [userId]);
    if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  }
  return { key: await unwrap(masterRaw, userId, row), version: Number(row.key_version) };
};

export const sealJson = async (key: CryptoKey, version: number, aad: string, value: unknown): Promise<Sealed> => {
  const out = await seal(key, enc.encode(JSON.stringify(value)), aad);
  return { ciphertext: bytesToBase64(out.ciphertext), nonce: bytesToBase64(out.nonce), keyVersion: version };
};

export const openJson = async (key: CryptoKey, aad: string, ciphertext: string, nonce: string): Promise<JsonObject> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(await open(key, base64ToBytes(ciphertext), base64ToBytes(nonce), aad)));
  } catch {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
  if (!isObject(parsed)) {throw new HttpError(500, "INTERNAL", "internal error");}
  return parsed;
};

export const sealFields = (key: CryptoKey, version: number, aad: string, fields: SecretFields): Promise<Sealed> =>
  sealJson(key, version, aad, fields);

export const openFields = async (key: CryptoKey, aad: string, ciphertext: string, nonce: string): Promise<SecretFields> => {
  const parsed = await openJson(key, aad, ciphertext, nonce);
  const fields: SecretFields = {};
  if (typeof parsed === "object" && parsed !== null) {
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value === "string") {fields[name] = value;}
    }
  }
  return fields;
};
