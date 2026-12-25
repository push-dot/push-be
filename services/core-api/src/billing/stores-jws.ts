import { X509Certificate } from "node:crypto";
import type { HttpError } from "../http.ts";
import { bytesOf, notConfigured, invalidSignature, jsonOf } from "./stores-shared.ts";
import type { JsonObject } from "./stores-shared.ts";

export const exactBytes = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
};

const spkiBytes = (key: string): Uint8Array => {
  const trimmed = key.includes("BEGIN")
    ? key.replaceAll(/-----BEGIN [^-]+-----/g, "").replaceAll(/-----END [^-]+-----/g, "").replaceAll(/\s+/g, "")
    : key.replaceAll(/\s+/g, "");
  return bytesOf(trimmed);
};

const importVerifyKey = async (material: string, alg: string, onFail: () => HttpError): Promise<CryptoKey> => {
  const algorithm = alg === "ES256"
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  try {
    return await crypto.subtle.importKey("spki", exactBytes(spkiBytes(material)), algorithm, false, ["verify"]);
  } catch {
    throw onFail();
  }
};

export const jwsParts = (token: string): [string, string, string] | null => {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {return null;}
  return [parts[0], parts[1], parts[2]];
};

export const verifyJws = async (
  token: string,
  material: string,
  onKeyFail: () => HttpError = () => notConfigured("store verify key is not configured"),
): Promise<JsonObject> => {
  const parts = jwsParts(token.trim());
  if (!parts) {throw invalidSignature();}
  let header: JsonObject;
  try {
    header = jsonOf(bytesOf(parts[0]));
  } catch {
    throw invalidSignature();
  }
  const alg = typeof header.alg === "string" ? header.alg : "";
  if (alg !== "ES256" && alg !== "RS256") {throw invalidSignature();}
  const key = await importVerifyKey(material, alg, onKeyFail);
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

const x5cList = (token: string): Array<string> => {
  const parts = jwsParts(token.trim());
  if (!parts) {throw invalidSignature();}
  let header: JsonObject;
  try {
    header = jsonOf(bytesOf(parts[0]));
  } catch {
    throw invalidSignature();
  }
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length === 0) {throw invalidSignature();}
  const certs = x5c.filter((item): item is string => typeof item === "string" && item.length > 0);
  if (certs.length !== x5c.length) {throw invalidSignature();}
  return certs;
};

const certsOf = (x5c: Array<string>): Array<X509Certificate> => x5c.map((item) => {
  try {
    return new X509Certificate(bytesOf(item));
  } catch {
    throw invalidSignature();
  }
});

const spkiMaterial = (cert: X509Certificate): string => {
  const exported = cert.publicKey.export({ format: "pem", type: "spki" });
  return typeof exported === "string" ? exported : new TextDecoder().decode(exported);
};

const rootCert = (pem: string | undefined): X509Certificate => {
  try {
    if (!pem?.trim()) {throw new Error("missing");}
    return new X509Certificate(pem);
  } catch {
    throw notConfigured("app store root is not configured");
  }
};

const signedBy = (cert: X509Certificate, issuer: X509Certificate): boolean => {
  try {
    return cert.verify(issuer.publicKey);
  } catch {
    return false;
  }
};

interface DerItem { tag: number; start: number; end: number }

const derItem = (der: Uint8Array, at: number): DerItem => {
  const first = der[at + 1];
  const size = first < 0x80 ? 0 : first & 0x7f;
  let length = first < 0x80 ? first : 0;
  for (let i = 0; i < size; i++) {length = length * 256 + der[at + 2 + i];}
  const start = at + 2 + size;
  return { tag: der[at], start, end: start + length };
};

const children = (der: Uint8Array, parent: { start: number; end: number }): Array<DerItem> => {
  const out = [];
  for (let at = parent.start; at < parent.end;) {
    const item = derItem(der, at);
    out.push(item);
    at = item.end;
  }
  return out;
};

const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// The extension ids of a certificate: Certificate > tbsCertificate > [3] > Extensions > Extension > extnID.
const extensionIds = (cert: X509Certificate): Set<string> => {
  const der = new Uint8Array(cert.raw);
  try {
    const tbs = children(der, derItem(der, 0))[0];
    const wrapper = children(der, tbs).find((item) => item.tag === 0xa3);
    if (!wrapper) {return new Set();}
    return new Set(children(der, children(der, wrapper)[0]).map((ext) => {
      const id = children(der, ext)[0];
      return hex(der.subarray(id.start, id.end));
    }));
  } catch {
    return new Set();
  }
};

// 1.2.840.113635.100.6.11.1 marks Apple's receipt-signing leaf, 1.2.840.113635.100.6.2.1 the WWDR intermediate.
// Apple Root G3 signs other Apple certificates too, so a chain to the root alone does not prove the App Store signed it.
const APPLE_LEAF_OID = "2a864886f76364060b01";
const APPLE_INTERMEDIATE_OID = "2a864886f76364060201";

const current = (cert: X509Certificate, now: Date): boolean =>
  Date.parse(cert.validFrom) <= now.getTime() && now.getTime() <= Date.parse(cert.validTo);

export const appleVerified = async (token: string, rootPem: string | undefined, now: Date): Promise<{ payload: JsonObject; leaf: string }> => {
  const certs = certsOf(x5cList(token));
  if (certs.length < 2) {throw invalidSignature();}
  const leaf = spkiMaterial(certs[0]);
  const payload = await verifyJws(token, leaf, invalidSignature);
  const root = rootCert(rootPem);
  for (let i = 0; i < certs.length - 1; i++) {
    if (!signedBy(certs[i], certs[i + 1])) {throw invalidSignature();}
  }
  const last = certs.at(-1);
  if (!last || !signedBy(last, root)) {throw invalidSignature();}
  if (certs.slice(1).some((cert) => !cert.ca) || !certs.every((cert) => current(cert, now))) {throw invalidSignature();}
  if (!extensionIds(certs[0]).has(APPLE_LEAF_OID) || !extensionIds(certs[1]).has(APPLE_INTERMEDIATE_OID)) {throw invalidSignature();}
  return { payload, leaf };
};

export const b64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) {bin += String.fromCharCode(byte);}
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const jwtPart = (value: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(value)));

export const importSigningKey = async (pem: string, alg: "ES256" | "RS256"): Promise<CryptoKey> => {
  const algorithm = alg === "ES256"
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  try {
    return await crypto.subtle.importKey("pkcs8", exactBytes(spkiBytes(pem)), algorithm, false, ["sign"]);
  } catch {
    throw notConfigured(alg === "ES256" ? "app store is not configured" : "google play is not configured");
  }
};

export const signedJwt = async (header: JsonObject, payload: JsonObject, key: CryptoKey, alg: "ES256" | "RS256"): Promise<string> => {
  const unsigned = `${jwtPart(header)}.${jwtPart(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign(
    alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  ));
  return `${unsigned}.${b64url(sig)}`;
};
