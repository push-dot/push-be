// Signs App Store receipts and notices for tests: a real certificate chain with Apple's marker extensions.
export type JwsHeader = { x5c?: Array<string>; alg?: string };

export const bytesText = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {bin += String.fromCharCode(bytes[i]);}
  return bin;
};
export const b64url = (bytes: Uint8Array): string => btoa(bytesText(bytes))
  .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const b64std = (bytes: Uint8Array): string => btoa(bytesText(bytes));

export const text64 = (value: string): string => b64url(new TextEncoder().encode(value));

export const jws = async (payload: unknown, privateKey: CryptoKey, header: JwsHeader = {}): Promise<string> => {
  const head = text64(JSON.stringify({ alg: "ES256", ...header }));
  const body = text64(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(`${head}.${body}`)));
  return `${head}.${body}.${b64url(sig)}`;
};

export const concat = (...parts: Array<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

export const derLen = (length: number): Uint8Array => {
  if (length < 128) {return Uint8Array.from([length]);}
  if (length < 256) {return Uint8Array.from([0x81, length]);}
  return Uint8Array.from([0x82, length >> 8, length & 0xff]);
};

export const tag = (id: number, body: Uint8Array): Uint8Array => concat(Uint8Array.from([id]), derLen(body.length), body);

export const encodeOid = (value: string): Uint8Array => {
  const parts = value.split(".").map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const stack = [part & 0x7f];
    let n = part >> 7;
    while (n > 0) {
      stack.unshift((n & 0x7f) | 0x80);
      n >>= 7;
    }
    bytes.push(...stack);
  }
  return Uint8Array.from(bytes);
};

export const oid = (value: string): Uint8Array => tag(0x06, encodeOid(value));
export const derInt = (bytes: Uint8Array): Uint8Array => {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && (bytes[i + 1] & 0x80) === 0) {i += 1;}
  const trimmed = bytes.subarray(i);
  const body = trimmed[0] & 0x80 ? concat(Uint8Array.from([0x00]), trimmed) : trimmed;
  return tag(0x02, body);
};

// BER's "length unknown" form, which OpenSSL reads and a DER walk does not.
const wrap = (id: number, body: Uint8Array, indefinite: boolean): Uint8Array =>
  indefinite ? concat(Uint8Array.from([id, 0x80]), body, Uint8Array.from([0, 0])) : tag(id, body);

export const certDer = async (
  subjectKey: CryptoKey | Uint8Array,
  issuerKey: CryptoKey,
  subject: string,
  issuer: string,
  serial: number,
  extensions: Array<Uint8Array> = [],
  validity = ["260101000000Z", "361231235959Z"],
  indefinite = false,
): Promise<Uint8Array> => {
  const alg = tag(0x30, oid("1.2.840.10045.4.3.2"));
  const dn = (cn: string): Uint8Array => tag(0x30, tag(0x31, tag(0x30, concat(oid("2.5.4.3"), tag(0x0c, new TextEncoder().encode(cn))))));
  const spki = subjectKey instanceof Uint8Array ? subjectKey : new Uint8Array(await crypto.subtle.exportKey("spki", subjectKey));
  const tbs = tag(0x30, concat(
    tag(0xa0, tag(0x02, Uint8Array.from([2]))),
    derInt(Uint8Array.from([serial])),
    alg,
    dn(issuer),
    tag(0x30, concat(tag(0x17, new TextEncoder().encode(validity[0])), tag(0x17, new TextEncoder().encode(validity[1])))),
    dn(subject),
    spki,
    ...(extensions.length ? [wrap(0xa3, tag(0x30, concat(...extensions)), indefinite)] : []),
  ));
  const signed = new ArrayBuffer(tbs.byteLength);
  new Uint8Array(signed).set(tbs);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, issuerKey, signed));
  const signature = tag(0x30, concat(derInt(raw.subarray(0, 32)), derInt(raw.subarray(32))));
  return tag(0x30, concat(tbs, alg, tag(0x03, concat(Uint8Array.from([0x00]), signature))));
};

export const extension = (id: string, value: Uint8Array, critical = false): Uint8Array =>
  tag(0x30, concat(oid(id), critical ? tag(0x01, Uint8Array.from([0xff])) : new Uint8Array(), tag(0x04, value)));
export const CA = extension("2.5.29.19", tag(0x30, tag(0x01, Uint8Array.from([0xff]))), true);
export const APPLE_LEAF = extension("1.2.840.113635.100.6.11.1", tag(0x05, new Uint8Array()));
export const APPLE_MID = extension("1.2.840.113635.100.6.2.1", tag(0x05, new Uint8Array()));

export type ChainShape = { mid?: Array<Uint8Array>; leaf?: Array<Uint8Array>; leafValidity?: Array<string>; midSpki?: Uint8Array; leafBer?: boolean };

// Real App Store chains: a CA intermediate with the WWDR marker, a leaf with the receipt-signing marker.
export const appleChain = async (shape: ChainShape = {}) => {
  const root = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const mid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const leaf = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const rootDer = await certDer(root.publicKey, root.privateKey, "root", "root", 1, [CA]);
  const midDer = await certDer(shape.midSpki ?? mid.publicKey, root.privateKey, "mid", "root", 2, shape.mid ?? [CA, APPLE_MID]);
  const leafDer = await certDer(leaf.publicKey, mid.privateKey, "leaf", "mid", 3, shape.leaf ?? [APPLE_LEAF], shape.leafValidity, shape.leafBer);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", leaf.publicKey));
  return {
    rootPem: `-----BEGIN CERTIFICATE-----\n${b64std(rootDer)}\n-----END CERTIFICATE-----`,
    leafPem: `-----BEGIN PUBLIC KEY-----\n${b64std(spki)}\n-----END PUBLIC KEY-----`,
    x5c: [b64std(leafDer), b64std(midDer)],
    privateKey: leaf.privateKey,
  };
};
