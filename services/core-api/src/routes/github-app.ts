import { github } from "../outside.ts";
import { base64ToBytes } from "../crypto.ts";
import { HttpError } from "../http.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx, JobCtx } from "../types.ts";

export const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
export const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const asObject = (value: unknown): JsonObject => (isJsonObject(value) ? value : {});

export const installationIdOf = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const tlv = (tag: number, body: Array<number>): Array<number> => {
  const length = body.length;
  const head = length < 0x80 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return [tag, ...head, ...body];
};

const pkcs8FromPkcs1 = (pkcs1: Uint8Array): Uint8Array => {
  const rsa = tlv(0x30, [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return new Uint8Array(tlv(0x30, [0x02, 0x01, 0x00, ...rsa, ...tlv(0x04, [...pkcs1])]));
};

const privateKey = (pem: string): Uint8Array => {
  const match = pem.replaceAll(String.raw`\n`, "\n").match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!match) {throw new Error("unreadable private key");}
  const der = base64ToBytes(match[2].replaceAll(/\s+/g, ""));
  return match[1] === "RSA PRIVATE KEY" ? pkcs8FromPkcs1(der) : der;
};

const bytesOf = (value: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(value.byteLength);
  new Uint8Array(copy).set(value);
  return copy;
};

const base64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) {bin += String.fromCharCode(byte);}
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/**
 * What an installation token may touch: one repository ("owner/name"), and, when given, only these
 * permissions. Without permissions the token keeps the app's, limited to that repository.
 */
export interface TokenScope {
  /** Absent: every repository of the installation (listing them needs no more than metadata). */
  repo?: string;
  permissions?: Readonly<Record<string, "read" | "write">>;
}

/** Code runs: push the session branch and open its pull request. */
export const CODE_PUSH = { contents: "write", pull_requests: "write", metadata: "read" } as const;
/** Opening a pull request for a branch that is already pushed. The head and base refs are read through contents. */
export const PULL_REQUEST_WRITE = { contents: "read", pull_requests: "write", metadata: "read" } as const;
/** Listing the repositories an installation can reach. */
export const METADATA_READ = { metadata: "read" } as const;
/** Reading files of one repository. */
export const CONTENTS_READ = { contents: "read", metadata: "read" } as const;

export const installationToken = async (ctx: JobCtx, installationId: number, scope: TokenScope): Promise<string> => {
  if (!ctx.env.GITHUB_APP_ID || !ctx.env.GITHUB_APP_PRIVATE_KEY) {throw notConfigured("github app is not configured");}
  const token = await appToken(ctx);
  const http = github(ctx);
  const body: JsonObject = scope.repo === undefined ? {} : { repositories: [scope.repo.split("/")[1] ?? ""] };
  if (scope.permissions) {body.permissions = { ...scope.permissions };}
  const res = await http(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify(body),
  });
  // 422: the installation cannot reach that repository, or the app lacks a permission asked for.
  if (res.status === 422) {throw new HttpError(403, "GITHUB_REPO_NOT_ALLOWED", "the GitHub App cannot access this repository");}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not mint an installation token");}
  const value = String(asObject(await res.json()).token ?? "");
  if (!value) {throw new HttpError(502, "GITHUB_API_ERROR", "could not mint an installation token");}
  return value;
};

const appToken = async (ctx: JobCtx): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "pkcs8", bytesOf(privateKey(String(ctx.env.GITHUB_APP_PRIVATE_KEY))), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const encoder = new TextEncoder();
  const seconds = Math.floor(ctx.now.getTime() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(encoder.encode(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: ctx.env.GITHUB_APP_ID })));
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64url(signature)}`;
};

export const accountLogin = async (ctx: Ctx, installationId: number): Promise<string | null> => {
  if (!ctx.env.GITHUB_APP_ID || !ctx.env.GITHUB_APP_PRIVATE_KEY) {return null;}
  try {
    const token = await appToken(ctx);
    const http = github(ctx);
    const res = await http(`https://api.github.com/app/installations/${installationId}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "push-core",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!res.ok) {return null;}
    return String(asObject(asObject(await res.json()).account).login ?? "") || null;
  } catch {
    return null;
  }
};
