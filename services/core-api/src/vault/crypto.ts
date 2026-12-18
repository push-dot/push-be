/**
 * Envelope encryption for the vault. Each user has one random 32-byte data key, wrapped with the Worker
 * secret VAULT_MASTER_KEY (not TOKEN_ENCRYPTION_KEY). Each secret is encrypted with that user's data key.
 *   wrap AAD:   "<userId>|vault-key|v<version>"
 *   secret AAD: "<userId>|<secretId>|<kind>|<domain>"
 * A value is never logged, never put in an error and never returned except by the reveal route.
 */

import { one, query } from "../db.ts";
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

const KEY_ROW = "SELECT encode(wrapped_key, 'base64') AS wrapped_key, encode(nonce, 'base64') AS nonce, key_version, kek_version FROM vault_keys WHERE user_id = $1";

/** One KEK version. The current key wraps new data keys; previous keys only unwrap during rotation. */
export type KekKey = { version: number; raw: string };
export type KekRing = { current: number; keys: ReadonlyArray<KekKey> };
export type KekSource = string | KekRing | undefined;

export type KekEnv = {
  VAULT_MASTER_KEY?: string;
  VAULT_MASTER_KEY_PREVIOUS?: string;
  VAULT_KEK_VERSION?: string;
};

const ringOf = (source: KekSource): KekRing =>
  typeof source === "object" && source !== null
    ? source
    : { current: KEY_VERSION, keys: [{ version: KEY_VERSION, raw: source ?? "" }] };

/** The env form of the ring: VAULT_MASTER_KEY is current, VAULT_MASTER_KEY_PREVIOUS is one version older. */
export const ringFromEnv = (env: KekEnv): KekRing | null => {
  const currentRaw = env.VAULT_MASTER_KEY?.trim();
  if (!currentRaw) {return null;}
  const parsed = Number(env.VAULT_KEK_VERSION ?? KEY_VERSION);
  const current = Number.isInteger(parsed) && parsed > 0 ? parsed : KEY_VERSION;
  const keys: Array<KekKey> = [{ version: current, raw: currentRaw }];
  const previous = env.VAULT_MASTER_KEY_PREVIOUS?.trim();
  if (previous && current > 1) {keys.push({ version: current - 1, raw: previous });}
  return { current, keys };
};

const keyFor = async (ring: KekRing, version: number): Promise<CryptoKey> => {
  const found = ring.keys.find((item) => item.version === version);
  if (!found) {throw new HttpError(500, "INTERNAL", "internal error");}
  return master(found.raw);
};

const unwrap = async (source: KekSource, userId: string, row: Row): Promise<CryptoKey> => {
  const version = Number(row.kek_version ?? row.key_version);
  const wrapper = await keyFor(ringOf(source), version);
  try {
    const raw = await open(wrapper, base64ToBytes(String(row.wrapped_key)), base64ToBytes(String(row.nonce)), keyAad(userId, version));
    return await importData(raw);
  } catch {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
};

/** The user's data key. With create, a user without one gets a new key; two first calls meet on the primary key. */
export const dataKeyOf = async (run: Query, source: KekSource, userId: string, create: boolean): Promise<{ key: CryptoKey; version: number } | null> => {
  const ring = ringOf(source);
  let row = await one(run, KEY_ROW, [userId]);
  if (!row) {
    if (!create) {return null;}
    const wrapper = await keyFor(ring, ring.current);
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await seal(wrapper, raw, keyAad(userId, ring.current));
    await one(run,
      "INSERT INTO vault_keys (user_id, wrapped_key, nonce, key_version, kek_version) VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), $4, $5) ON CONFLICT (user_id) DO NOTHING RETURNING user_id",
      [userId, bytesToBase64(wrapped.ciphertext), bytesToBase64(wrapped.nonce), KEY_VERSION, ring.current]);
    row = await one(run, KEY_ROW, [userId]);
    if (!row) {throw new HttpError(500, "INTERNAL", "internal error");}
  }
  return { key: await unwrap(ring, userId, row), version: Number(row.key_version) };
};

/** Re-wrap one user's data key with `targetVersion`. The data key itself never changes. */
export const rewrapDataKey = async (run: Query, source: KekSource, userId: string, targetVersion: number): Promise<boolean> => {
  const ring = ringOf(source);
  const target = await keyFor(ring, targetVersion);
  const row = await one(run, KEY_ROW, [userId]);
  if (!row) {return false;}
  const from = Number(row.kek_version ?? row.key_version);
  if (from === targetVersion) {return false;}
  const raw = await open(
    await keyFor(ring, from),
    base64ToBytes(String(row.wrapped_key)),
    base64ToBytes(String(row.nonce)),
    keyAad(userId, from),
  );
  const wrapped = await seal(target, raw, keyAad(userId, targetVersion));
  await query(run,
    "UPDATE vault_keys SET wrapped_key = decode($2, 'base64'), nonce = decode($3, 'base64'), kek_version = $4 WHERE user_id = $1",
    [userId, bytesToBase64(wrapped.ciphertext), bytesToBase64(wrapped.nonce), targetVersion]);
  return true;
};

/** Rotate every data key that is not on `targetVersion` yet. Returns how many were re-wrapped. */
export const rotateKek = async (run: Query, source: KekSource, targetVersion: number): Promise<number> => {
  const ring = ringOf(source);
  await keyFor(ring, targetVersion);
  const rows = await query(run,
    "SELECT user_id FROM vault_keys WHERE kek_version IS DISTINCT FROM $1 ORDER BY user_id",
    [targetVersion]);
  let rotated = 0;
  for (const row of rows.rows) {
    if (await rewrapDataKey(run, ring, String(row.user_id), targetVersion)) {rotated += 1;}
  }
  return rotated;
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
