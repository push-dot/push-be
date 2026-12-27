import { maskSensitiveNumbers } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { outside } from "../outside.ts";
import { HttpError, sha256Hex, withTrace } from "../http.ts";
import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { ts } from "../page.ts";
import { cipher, open, seal } from "../token-seal.ts";
import { errorForLog } from "../error-log.ts";
import { appleBundles } from "../billing/stores-apple.ts";
import { backToClient } from "./auth-oauth.ts";
import { PLACEHOLDER_NAME, personName } from "./provider-profile.ts";
import { readObject } from "./recruiting-shared.ts";
import { completePersonalSocial } from "./social-sign-in.ts";
import { profilePublicOf } from "./profile-choice.ts";

const CALLBACK_PATH = "/api/v1/auth/apple/callback";
const NATIVE_PATH = "/api/v1/auth/apple/native";
const APPLE_ISS = "https://appleid.apple.com";
const APPLE_KEYS = "https://appleid.apple.com/auth/keys";
const APPLE_TOKEN = "https://appleid.apple.com/auth/token";
const APPLE_REVOKE = "https://appleid.apple.com/auth/revoke";
const SKEW_MS = 60_000;
const SECRET_S = 300;

type Jwk = JsonWebKey & { kid?: string };

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses `text` as JSON (throws on a syntax error); anything but an object reads as empty. */
const parseObject = (text: string): JsonObject => {
  const parsed: unknown = JSON.parse(text);
  return isJsonObject(parsed) ? parsed : {};
};

let jwksCache: { at: number; keys: Array<Jwk> } | null = null;
let jwksReloadedAt: number | null = null;

export const resetAppleJwks = (): void => {
  jwksCache = null;
  jwksReloadedAt = null;
};

const copyBytes = (bytes: Uint8Array): ArrayBuffer => {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
};

const bytesToB64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const b of bytes) {bin += String.fromCharCode(b);}
  return btoa(bin).replaceAll('+', "-").replaceAll('/', "_").replaceAll(/=+$/g, "");
};

const b64urlToBytes = (value: string): Uint8Array => {
  const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  const bin = atob(value.replaceAll('-', "+").replaceAll('_', "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {out[i] = bin.charCodeAt(i);}
  return out;
};

const pemToDer = (pem: string): ArrayBuffer => {
  const body = pem.replaceAll(String.raw`\n`, "\n").replaceAll(/-----[^-]+-----/g, "").replaceAll(/\s/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {out[i] = bin.charCodeAt(i);}
  return copyBytes(out);
};

const signEs256 = async (pem: string, kid: string, payload: JsonObject): Promise<string> => {
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(pem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = bytesToB64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid })));
  const body = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const input = `${header}.${body}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input)));
  return `${input}.${bytesToB64url(sig)}`;
};

const requireText = (body: JsonObject, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || !value.trim()) {throw new HttpError(400, "VALIDATION_ERROR", "required", { field: key });}
  return value.trim();
};

const appleEnv = (ctx: Ctx) => {
  const clientId = ctx.env.APPLE_CLIENT_ID || "";
  const teamId = ctx.env.APPLE_TEAM_ID || "";
  const keyId = ctx.env.APPLE_KEY_ID || "";
  const privateKey = ctx.env.APPLE_PRIVATE_KEY || "";
  if (!clientId || !teamId || !keyId || !privateKey) {
    throw new HttpError(503, "NOT_CONFIGURED", "oauth provider apple is not configured");
  }
  return { clientId, teamId, keyId, privateKey };
};

const fetchJwks = async (ctx: Ctx): Promise<Array<Jwk>> => {
  const fetchImpl = withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "signIn"));
  let body: JsonObject;
  try {
    const res = await fetchImpl(APPLE_KEYS);
    if (!res.ok) {throw new Error("status");}
    const parsed: unknown = await res.json();
    body = isJsonObject(parsed) ? parsed : {};
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "apple jwks fetch failed");
  }
  const keys: Array<Jwk> = [];
  if (Array.isArray(body.keys)) {
    for (const key of body.keys) {if (isJsonObject(key)) {keys.push(key);}}
  }
  if (!keys.length) {throw new HttpError(502, "PROVIDER_ERROR", "apple jwks fetch failed");}
  jwksCache = { at: ctx.now.getTime(), keys };
  return keys;
};

// Apple changes its keys: a key id the kept list does not have loads the list again, at most once a minute.
const appleKey = async (ctx: Ctx, kid: unknown): Promise<Jwk | undefined> => {
  const kept = jwksCache && ctx.now.getTime() - jwksCache.at < 3_600_000 ? jwksCache.keys : null;
  const found = (kept ?? await fetchJwks(ctx)).find((key) => key.kid === kid);
  if (found || !kept || (jwksReloadedAt !== null && ctx.now.getTime() - jwksReloadedAt < 60_000)) {return found;}
  jwksReloadedAt = ctx.now.getTime();
  return (await fetchJwks(ctx)).find((key) => key.kid === kid);
};

const verifyIdentity = async (
  ctx: Ctx,
  token: string,
  audiences: Array<string>,
  nonce: string | null,
): Promise<{ sub: string; email: string | null; emailVerified: boolean }> => {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");
  }
  let header: JsonObject;
  try {
    header = parseObject(new TextDecoder().decode(b64urlToBytes(parts[0])));
  } catch {
    throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");
  }
  if (header.alg !== "RS256" || !header.kid) {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  const jwk = await appleKey(ctx, header.kid);
  if (!jwk || jwk.kty !== "RSA" || jwk.alg !== "RS256") {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  let ok: boolean;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      copyBytes(b64urlToBytes(parts[2])),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
  } catch (error) {
    if (error instanceof HttpError) {throw error;}
    throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");
  }
  if (!ok) {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  let claims: JsonObject;
  try {
    claims = parseObject(new TextDecoder().decode(b64urlToBytes(parts[1])));
  } catch {
    throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");
  }
  if (claims.iss !== APPLE_ISS) {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  const aud = claims.aud;
  const audOk = audiences.some((audience) => aud === audience || (Array.isArray(aud) && aud.includes(audience)));
  if (!audOk) {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp) || exp * 1000 + SKEW_MS < ctx.now.getTime()) {
    throw new HttpError(401, "TOKEN_EXPIRED", "identity token expired");
  }
  if ((nonce !== null && nonce !== undefined)) {
    const claim = typeof claims.nonce === "string" ? claims.nonce.toLowerCase() : "";
    if (claim !== await sha256Hex(nonce)) {throw new HttpError(401, "UNAUTHENTICATED", "nonce mismatch");}
  }
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  if (!sub) {throw new HttpError(401, "UNAUTHENTICATED", "invalid identity token");}
  const email = typeof claims.email === "string" && claims.email.trim() ? claims.email.trim().toLowerCase() : null;
  const emailVerified = claims.email_verified === true || claims.email_verified === "true";
  return { sub, email, emailVerified };
};

const nameFrom = (raw: string | null): string => {
  if (!raw) {return "";}
  try {
    const { name } = parseObject(raw);
    const person: JsonObject = typeof name === "object" && name !== null && !Array.isArray(name) ? name : {};
    return personName(person.firstName, person.lastName);
  } catch {
    return "";
  }
};

const clientSecret = async (ctx: Pick<Ctx, "now">, cfg: ReturnType<typeof appleEnv>): Promise<string> => {
  const iat = Math.floor(ctx.now.getTime() / 1000);
  try {
    return await signEs256(cfg.privateKey, cfg.keyId, {
      iss: cfg.teamId,
      iat,
      exp: iat + SECRET_S,
      aud: APPLE_ISS,
      sub: cfg.clientId,
    });
  } catch {
    throw new HttpError(503, "NOT_CONFIGURED", "apple key is unreadable");
  }
};

// The words RFC 6749 gives a refused token request; anything else in the answer stays out of the log.
const TOKEN_ERRORS = new Set(["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope"]);

const logRefusal = (step: "token exchange" | "revoke", status: number, answer: JsonObject): void => {
  const word = typeof answer.error === "string" && TOKEN_ERRORS.has(answer.error) ? ` ${answer.error}` : "";
  console.error(`oauth apple ${step} failed: ${status}${word}`);
};

const appleCallback = async (ctx: Ctx): Promise<Response> => {
  const cfg = appleEnv(ctx);
  const form = new URLSearchParams(await ctx.request.text());
  const code = form.get("code") || "";
  const state = form.get("state") || "";
  if (!state) {throw new HttpError(401, "UNAUTHENTICATED", "invalid state");}
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, account_type",
    [state]);
  if (!rec || String(rec.provider) !== "apple") {throw new HttpError(401, "UNAUTHENTICATED", "invalid state");}
  if (ctx.now.getTime() > Date.parse(String(rec.expires_at))) {throw new HttpError(401, "UNAUTHENTICATED", "state expired");}
  // The browser stands on this page, so from here on every end goes back to the client, never as JSON.
  const back = backToClient(ctx, rec);
  const denied = form.get("error");
  if (denied || !code) {return back("error", denied === "user_cancelled_authorize" ? "SIGN_IN_CANCELLED" : "PROVIDER_ERROR");}
  let step = "token exchange";
  try {
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: await clientSecret(ctx, cfg),
      code,
      grant_type: "authorization_code",
      redirect_uri: String(rec.redirect_uri),
    });
    const tokenRes = await withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "signIn"))(APPLE_TOKEN, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const parsed: unknown = await tokenRes.json();
    const answer = isJsonObject(parsed) ? parsed : {};
    const idToken = answer.id_token;
    if (!tokenRes.ok || typeof idToken !== "string" || !idToken) {
      logRefusal("token exchange", tokenRes.status, answer);
      return back("error", "PROVIDER_ERROR");
    }
    step = "identity check";
    const identity = await verifyIdentity(ctx, idToken, [cfg.clientId], null);
    const refresh = typeof answer.refresh_token === "string" ? answer.refresh_token : "";
    step = "sign-in";
    const display = maskSensitiveNumbers(nameFrom(form.get("user")) || PLACEHOLDER_NAME);
    const codeValue = crypto.randomUUID().replaceAll('-', "") + crypto.randomUUID().replaceAll('-', "");
    const expires = new Date(ctx.now.getTime() + 60_000).toISOString();
    await query(ctx.deps.query,
      "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, used_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11)",
      [codeValue, null, String(rec.code_challenge), expires, ctx.now.toISOString(), "apple", identity.sub, identity.email, identity.emailVerified, display, "PERSONAL"]);
    if (refresh && keepsToken(ctx)) {await holdWebToken(ctx, codeValue, { clientId: cfg.clientId, token: refresh, hint: "refresh_token" });}
    return back("code", codeValue);
  } catch (error) {
    console.error(`oauth apple ${step} failed: ${errorForLog(error)}`);
    return back("error", "PROVIDER_ERROR");
  }
};

const appleNative = async (ctx: Ctx): Promise<Response> => {
  const bundleIds = appleBundles(ctx.env);
  if (bundleIds.length === 0) {throw new HttpError(503, "NOT_CONFIGURED", "oauth provider apple is not configured");}
  const body = await readObject(ctx.request);
  const identityToken = requireText(body, "identityToken");
  const nonce = requireText(body, "nonce");
  const profilePublic = profilePublicOf(body);
  const fullName = typeof body.fullName === "object" && body.fullName !== null && !Array.isArray(body.fullName) ? body.fullName : {};
  const identity = await verifyIdentity(ctx, identityToken, bundleIds, nonce);
  // The client picks the nonce, so a captured request replays until the token expires; one token signs in once.
  const fresh = await one(ctx.deps.query,
    "INSERT INTO notification_dedupes (dedupe_key, created_at) VALUES ($1, $2::timestamptz) ON CONFLICT (dedupe_key) DO NOTHING RETURNING dedupe_key",
    ["apple-native:" + await sha256Hex(identityToken.slice(0, identityToken.lastIndexOf("."))), ctx.now.toISOString()]);
  if (!fresh) {throw new HttpError(401, "UNAUTHENTICATED", "identity token already used");}
  return completePersonalSocial(ctx, {
    provider: "apple",
    provider_subject: identity.sub,
    email: identity.email,
    email_verified: identity.emailVerified,
    display_name: maskSensitiveNumbers(personName(fullName.givenName, fullName.familyName) || PLACEHOLDER_NAME),
    account_type: "PERSONAL",
  }, profilePublic);
};

const postForm = async (ctx: Pick<Ctx, "deps" | "traceId" | "rid">, url: string, form: Record<string, string>): Promise<Response> =>
  withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "signIn"))(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });

// App Store guideline 5.1.1(v): deleting an account revokes the Sign in with Apple grant the app made.
// The app sends a fresh authorization code, so no token of the app is stored (the web has none to send: see
// holdWebToken). Apple issues the code to the app's own bundle id and takes it only with that app's key (D7): the key
// belongs to Push Bot (APPLE_BOT_BUNDLE_ID), so the caller
// passes only a code that Push Bot sent.
export const revokeAppleGrant = async (ctx: Ctx, code: string): Promise<void> => {
  const clientId = ctx.env.APPLE_BOT_BUNDLE_ID || "";
  const teamId = ctx.env.APPLE_TEAM_ID || "";
  const keyId = ctx.env.APPLE_KEY_ID || "";
  const privateKey = ctx.env.APPLE_PRIVATE_KEY || "";
  if (!clientId || !teamId || !keyId || !privateKey) {throw new HttpError(503, "NOT_CONFIGURED", "apple revoke is not configured");}
  const secret = await clientSecret(ctx, { clientId, teamId, keyId, privateKey });
  const tokenRes = await postForm(ctx, APPLE_TOKEN, { client_id: clientId, client_secret: secret, code, grant_type: "authorization_code" });
  const parsed: unknown = await tokenRes.json().catch(() => ({}));
  const tokens = isJsonObject(parsed) ? parsed : {};
  const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : "";
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token : "";
  const token = refreshToken || accessToken;
  if (!tokenRes.ok || !token) {
    logRefusal("token exchange", tokenRes.status, tokens);
    throw new HttpError(502, "PROVIDER_ERROR", "apple code exchange failed");
  }
  const grant: AppleGrant = { clientId, token, hint: refreshToken ? "refresh_token" : "access_token" };
  try {
    await postRevoke(ctx, secret, grant);
  } catch (error) {
    // The code is spent, so only what it gave can be revoked later.
    if (keepsToken(ctx) && ctx.env.TOKEN_ENCRYPTION_KEY) {
      await keepForRetry(ctx, grant).catch((error_: unknown) => console.error(`apple grant not kept for a retry: ${errorForLog(error_)}`));
    }
    throw error;
  }
};

/** A token to revoke, with the client id it was issued for: Apple takes it with no other. */
type AppleGrant = { clientId: string; token: string; hint: string };
const APPLE_PURPOSE = "apple";

/** APPLE_TOKEN_KEEP: off or absent, no Apple token is stored. */
const keepsToken = (ctx: Ctx): boolean => ctx.env.APPLE_TOKEN_KEEP === "true";

// The token of a web sign-in is kept for one thing: the purge of the account ends the permission with it (the app
// sends a fresh code at deletion, the web has none). Nothing here may stop the sign-in.
const notKept = (error: unknown): void => console.error(`apple web token not kept: ${errorForLog(error)}`);

/** At the callback the account is not known, so the token waits on the exchange code, sealed with the code as its id. */
const holdWebToken = async (ctx: Ctx, code: string, grant: AppleGrant): Promise<void> => {
  try {
    const sealed = await seal(await cipher(ctx), JSON.stringify(grant), code, APPLE_PURPOSE);
    await query(ctx.deps.query,
      "UPDATE exchange_codes SET apple_token_ciphertext = decode($2, 'base64'), apple_token_nonce = decode($3, 'base64') WHERE code = $1",
      [code, sealed.ct, sealed.nonce]);
  } catch (error) {
    notKept(error);
  }
};

const TAKE_WEB_TOKEN = `WITH held AS (SELECT code, encode(apple_token_ciphertext, 'base64') AS ct, encode(apple_token_nonce, 'base64') AS nonce
    FROM exchange_codes WHERE code = $1 AND apple_token_ciphertext IS NOT NULL FOR UPDATE)
  UPDATE exchange_codes e SET apple_token_ciphertext = NULL, apple_token_nonce = NULL FROM held WHERE e.code = held.code
  RETURNING held.ct, held.nonce`;

const nothing = async (): Promise<void> => {};

/**
 * Takes the waiting token off a used exchange code. The answer stores it for the account, sealed with the
 * account as its id; with nothing waiting it does nothing.
 */
export const takeWebToken = async (ctx: Ctx, code: string): Promise<(userId: string) => Promise<void>> => {
  if (!keepsToken(ctx)) {return nothing;}
  let held: Row | null;
  try {
    held = await one(ctx.deps.query, TAKE_WEB_TOKEN, [code]);
  } catch (error) {
    notKept(error);
    return nothing;
  }
  if (!held) {return nothing;}
  return async (userId) => {
    try {
      const key = await cipher(ctx);
      const sealed = await seal(key, await open(key, held.ct, held.nonce, code, APPLE_PURPOSE), userId, APPLE_PURPOSE);
      await query(ctx.deps.query,
        "INSERT INTO apple_sign_in_tokens (user_id, token_ciphertext, token_nonce, created_at, updated_at) VALUES ($1, decode($2, 'base64'), decode($3, 'base64'), $4, $4) ON CONFLICT (user_id) DO UPDATE SET token_ciphertext = EXCLUDED.token_ciphertext, token_nonce = EXCLUDED.token_nonce, updated_at = EXCLUDED.updated_at",
        [userId, sealed.ct, sealed.nonce, ts(ctx.now)]);
    } catch (error) {
      notKept(error);
    }
  };
};

const postRevoke = async (ctx: Pick<Ctx, "deps" | "traceId" | "rid">, secret: string, grant: AppleGrant): Promise<void> => {
  const res = await postForm(ctx, APPLE_REVOKE, {
    client_id: grant.clientId,
    client_secret: secret,
    token: grant.token,
    token_type_hint: grant.hint,
  });
  if (!res.ok) {
    const answer: unknown = await res.json().catch(() => ({}));
    logRefusal("revoke", res.status, isJsonObject(answer) ? answer : {});
    throw new HttpError(502, "PROVIDER_ERROR", "apple revoke failed");
  }
};

const keepForRetry = async (ctx: Ctx, grant: AppleGrant): Promise<void> => {
  const sealed = await seal(await cipher(ctx), JSON.stringify(grant), ctx.user.id, APPLE_PURPOSE);
  await query(ctx.deps.query,
    "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at) VALUES ($1,$2,'apple',decode($3,'base64'),decode($4,'base64'),0,$5,$6)",
    [crypto.randomUUID(), ctx.user.id, sealed.ct, sealed.nonce, ts(new Date(ctx.now.getTime() + 60 * 60 * 1000)), ts(ctx.now)]);
};

/** The hourly run's try at a grant that waits. `sealed` is the opened text keepForRetry sealed. */
export const retryAppleRevoke = async (ctx: Pick<Ctx, "deps" | "env" | "now">, sealed: string): Promise<boolean> => {
  const grant = parseObject(sealed);
  const clientId = String(grant.clientId ?? "");
  const teamId = ctx.env.APPLE_TEAM_ID || "";
  const keyId = ctx.env.APPLE_KEY_ID || "";
  const privateKey = ctx.env.APPLE_PRIVATE_KEY || "";
  if (!clientId || !teamId || !keyId || !privateKey) {return false;}
  const secret = await clientSecret(ctx, { clientId, teamId, keyId, privateKey });
  await postRevoke({ deps: ctx.deps, rid: crypto.randomUUID() }, secret, { clientId, token: String(grant.token ?? ""), hint: String(grant.hint ?? "") });
  return true;
};

export const dispatchAppleAuth = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method === "POST" && path === CALLBACK_PATH) {return appleCallback(ctx);}
  if (ctx.request.method === "POST" && path === NATIVE_PATH) {return appleNative(ctx);}
  return null;
};
