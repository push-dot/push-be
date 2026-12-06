import { base64ToBytes, hmacSha256Hex } from "../crypto.ts";
import { one, query } from "../db.ts";
import { HttpError, data, noContent, randomToken } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import type { Ctx } from "../types.ts";

const BASE = "/api/v1/integrations/github";
const CALLBACK = BASE + "/app/callback";
const WEBHOOK = "/api/v1/webhooks/github";
const APP_REDIRECT = "push://integrations/github/callback";
const STATE_TTL_MS = 600_000;

const SELECT = "SELECT installation_id, account_login, created_at FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1";
const UPSERT = "INSERT INTO github_installations (user_id, installation_id, account_login, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (installation_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_login = COALESCE(EXCLUDED.account_login, github_installations.account_login), deleted_at = NULL";
const DISCONNECT = "UPDATE github_installations SET deleted_at = $2 WHERE user_id = $1 AND deleted_at IS NULL";
const INSERT_STATE = "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1, 'github', '', 'push://integrations/github/callback', NULL, $2, $3, $4, 'GITHUB_APP')";
const TAKE_STATE = "DELETE FROM oauth_states WHERE state = $1 RETURNING state, expires_at, user_id, purpose";
const INSTALL_CREATED = "UPDATE github_installations SET account_login = COALESCE($2, account_login), deleted_at = NULL WHERE installation_id = $1";
const INSTALL_DELETED = "UPDATE github_installations SET deleted_at = $2 WHERE installation_id = $1";

const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const asObject = (value: unknown): JsonObject => (isJsonObject(value) ? value : {});

const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

const installationIdOf = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const signatureMatches = (header: string, expected: string): boolean => {
  const presented = header.startsWith("sha256=") ? header.slice(7) : "";
  if (presented.length !== expected.length) {return false;}
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);}
  return diff === 0;
};

const redirect = (status: string): Response =>
  new Response(null, { status: 302, headers: { location: `${APP_REDIRECT}?status=${status}` } });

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

const appToken = async (ctx: Ctx): Promise<string> => {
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

const accountLogin = async (ctx: Ctx, installationId: number): Promise<string | null> => {
  if (!ctx.env.GITHUB_APP_ID || !ctx.env.GITHUB_APP_PRIVATE_KEY) {return null;}
  try {
    const token = await appToken(ctx);
    const http = ctx.deps.fetch ?? fetch;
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

const load = (ctx: Ctx) => one(ctx.deps.query, SELECT, [ctx.user.id]);

const statusOf = (ctx: Ctx, row: Awaited<ReturnType<typeof load>>) => ({
  enabled: Boolean(ctx.env.GITHUB_APP_ID && ctx.env.GITHUB_APP_SLUG),
  connected: Boolean(row),
  installationId: row ? installationIdOf(row.installation_id) : null,
  accountLogin: row && row.account_login !== null && row.account_login !== undefined ? String(row.account_login) : null,
  connectedAt: row ? ts(row.created_at) : null,
});

export const githubStatus = async (ctx: Ctx): Promise<Response> => data(200, statusOf(ctx, await load(ctx)), ctx.rid);

export const githubInstall = async (ctx: Ctx): Promise<Response> => {
  const slug = ctx.env.GITHUB_APP_SLUG;
  if (!ctx.env.GITHUB_APP_ID || !slug) {throw notConfigured("github app is not configured");}
  const state = randomToken();
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query, INSERT_STATE, [state, expiresAt, ts(ctx.now), ctx.user.id]);
  const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`;
  return data(200, { installUrl, state, expiresAt }, ctx.rid);
};

export const githubCallback = async (ctx: Ctx): Promise<Response> => {
  const state = ctx.url.searchParams.get("state") || "";
  const rec = await one(ctx.deps.query, TAKE_STATE, [state]);
  if (!rec || rec.purpose !== "GITHUB_APP" || rec.user_id === null || rec.user_id === undefined) {
    throw unauthenticated("invalid state");
  }
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))) {throw unauthenticated("state expired");}
  if ((ctx.url.searchParams.get("setup_action") || "") !== "install") {return redirect("updated");}
  const installationId = installationIdOf(ctx.url.searchParams.get("installation_id"));
  if (installationId === null) {throw new HttpError(400, "VALIDATION_ERROR", "installation_id is missing");}
  const login = await accountLogin(ctx, installationId);
  await query(ctx.deps.query, UPSERT, [String(rec.user_id), installationId, login, ts(ctx.now)]);
  return redirect("connected");
};

export const githubDisconnect = async (ctx: Ctx): Promise<Response> => {
  await query(ctx.deps.query, DISCONNECT, [ctx.user.id, ts(ctx.now)]);
  return noContent(ctx.rid);
};

const handleInstallation = async (ctx: Ctx, payload: JsonObject): Promise<void> => {
  const installation = asObject(payload.installation);
  const installationId = installationIdOf(installation.id);
  if (installationId === null) {return;}
  const action = String(payload.action ?? "");
  if (action === "created") {
    const login = String(asObject(installation.account).login ?? "") || null;
    await query(ctx.deps.query, INSTALL_CREATED, [installationId, login]);
  } else if (action === "deleted") {
    await query(ctx.deps.query, INSTALL_DELETED, [installationId, ts(ctx.now)]);
  }
};

export const githubWebhook = async (ctx: Ctx): Promise<Response> => {
  const secret = ctx.env.GITHUB_APP_WEBHOOK_SECRET;
  if (!secret) {throw notConfigured("github webhook is not configured");}
  const raw = new Uint8Array(await ctx.request.arrayBuffer());
  const expected = await hmacSha256Hex(secret, raw);
  if (!signatureMatches(ctx.request.headers.get("x-hub-signature-256") || "", expected)) {
    throw unauthenticated("invalid webhook signature");
  }
  if (ctx.request.headers.get("x-github-event") === "installation") {
    let payload: JsonObject;
    try {
      payload = asObject(JSON.parse(new TextDecoder().decode(raw)));
    } catch {
      throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
    }
    await handleInstallation(ctx, payload);
  }
  return data(202, { received: true }, ctx.rid);
};

export const isGithubCallback = (method: string, path: string): boolean => method === "GET" && path === CALLBACK;
export const isGithubWebhook = (method: string, path: string): boolean => method === "POST" && path === WEBHOOK;

export const dispatchGithub = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === BASE && method === "GET") {return githubStatus(ctx);}
  if (path === BASE && method === "DELETE") {return githubDisconnect(ctx);}
  if (path === BASE + "/install" && method === "POST") {return githubInstall(ctx);}
  if (isGithubCallback(method, path)) {return githubCallback(ctx);}
  if (isGithubWebhook(method, path)) {return githubWebhook(ctx);}
  return null;
};
