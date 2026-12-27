import { maskSensitiveNumbers } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { outside } from "../outside.ts";
import { isUndefinedColumn, query, one } from "../db.ts";
import type { Row } from "../db.ts";
import { FREE_MAIL } from "../free-mail.ts";
import { HttpError, data, randomToken, withTrace } from "../http.ts";
import { errorForLog } from "../error-log.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { callbackOrigin } from "../oauth-origin.ts";

const STATE_MS = 10 * 60 * 1000;
const EXCHANGE_MS = 60 * 1000;
const LOCAL_CALLBACK = /^http:\/\/(?:localhost|127\.0\.0\.1):(\d{1,5})\/auth\/callback$/;

const INSERT_EXCHANGE = "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, used_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11)";
const INSERT_EXCHANGE_WITH_PICTURE = "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, used_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type, picture_url) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,$8,$9,$10,$11,$12)";

export const asRecord = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

export const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const allowedRedirect = (redirect: string, origins: string | undefined, dev: boolean): boolean => {
  if (redirect === "push://auth/callback") {return true;}
  const local = dev ? LOCAL_CALLBACK.exec(redirect) : null;
  if (local) {
    const port = Number(local[1]);
    return port >= 1 && port <= 65_535;
  }
  let target: URL;
  try { target = new URL(redirect); } catch { return false; }
  if (target.protocol !== "http:" && target.protocol !== "https:") {return false;}
  if (target.pathname !== "/auth/callback" || target.search || target.hash || target.username || target.password) {return false;}
  return (origins ?? "").split(",").map((item) => item.trim()).filter(Boolean).some((origin) => {
    try {
      const base = new URL(origin);
      return (base.pathname === "/" || base.pathname === "") && base.origin === target.origin;
    } catch {
      return false;
    }
  });
};

const accountTypeFrom = (value: string | null): "PERSONAL" | "EMPLOYER" => {
  if ((value === null || value === undefined) || value === "" || value === "PERSONAL") {return "PERSONAL";}
  if (value === "EMPLOYER") {return "EMPLOYER";}
  throw new HttpError(400, "VALIDATION_ERROR", "must be PERSONAL or EMPLOYER", { field: "accountType" });
};

const githubPrimaryEmail = async (fetchImpl: typeof fetch, access: string): Promise<{ email: string | null; verified: boolean }> => {
  try {
    const res = await fetchImpl("https://api.github.com/user/emails", {
      headers: { authorization: "Bearer " + access, accept: "application/json", "user-agent": "push-be" },
    });
    if (!res.ok) {return { email: null, verified: false };}
    const body: unknown = await res.json();
    if (!Array.isArray(body)) {return { email: null, verified: false };}
    for (const item of body) {
      if (!item || typeof item !== "object") {continue;}
      const row = asRecord(item);
      if (row.primary && row.verified && typeof row.email === "string" && row.email.trim()) {
        return { email: row.email.trim().toLowerCase(), verified: true };
      }
    }
    return { email: null, verified: false };
  } catch {
    return { email: null, verified: false };
  }
};

const PROVIDERS = new Map([
  ["google", {
    auth: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    user: "https://openidconnect.googleapis.com/v1/userinfo",
  }],
  ["github", {
    auth: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    user: "https://api.github.com/user",
  }],
]);

function providerCfg(env: Ctx["env"], provider: string) {
  const endpoints = PROVIDERS.get(provider);
  if (!endpoints) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const id = provider === "google" ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID;
  const secret = provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET;
  if (!id || !secret) {throw new HttpError(503, "NOT_CONFIGURED", `oauth provider ${provider} is not configured`);}
  return { id, secret, ...endpoints };
}

function appleCfg(env: Ctx["env"]) {
  const id = env.APPLE_CLIENT_ID || "";
  if (!id || !env.APPLE_TEAM_ID || !env.APPLE_KEY_ID || !env.APPLE_PRIVATE_KEY) {
    throw new HttpError(503, "NOT_CONFIGURED", "oauth provider apple is not configured");
  }
  return { id, secret: "form-post", auth: "https://appleid.apple.com/auth/authorize", token: "", user: "" };
}

export async function oauthStart(ctx: Ctx): Promise<Response> {
  const provider = ctx.url.pathname.split("/")[4] || "";
  if (provider !== "apple" && !PROVIDERS.has(provider)) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const accountType = accountTypeFrom(ctx.url.searchParams.get("accountType"));
  if ((provider === "github" || provider === "apple") && accountType === "EMPLOYER") {
    throw new HttpError(400, "VALIDATION_ERROR", "not allowed", { field: "accountType" });
  }
  const cfg = provider === "apple" ? appleCfg(ctx.env) : providerCfg(ctx.env, provider);
  const method = ctx.url.searchParams.get("codeChallengeMethod") || "";
  const challenge = ctx.url.searchParams.get("codeChallenge") || "";
  const redirect = ctx.url.searchParams.get("redirectUri") || "";
  if (method !== "S256") {throw new HttpError(400, "VALIDATION_ERROR", "must be S256", { field: "codeChallengeMethod" });}
  if (!challenge) {throw new HttpError(400, "VALIDATION_ERROR", "required", { field: "codeChallenge" });}
  if (!allowedRedirect(redirect, ctx.env.OAUTH_REDIRECT_ORIGINS, ctx.env.APP_ENV === "development")) {
    throw new HttpError(400, "VALIDATION_ERROR", "not allowed", { field: "redirectUri" });
  }
  const state = randomToken();
  const origin = callbackOrigin(ctx, provider === "apple" ? "apple" : provider === "github" ? "github_login" : "google");
  const callback = origin + "/api/v1/auth/" + provider + "/callback";
  const expires = new Date(ctx.now.getTime() + STATE_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose, account_type) VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,'LOGIN',$8)",
    [state, provider, challenge, callback, redirect, expires.toISOString(), ctx.now.toISOString(), accountType]);
  const q = new URLSearchParams({
    client_id: cfg.id,
    redirect_uri: callback,
    response_type: "code",
    state,
  });
  if (provider === "google") {
    q.set("scope", "openid email profile");
    q.set("access_type", "offline");
  } else if (provider === "apple") {
    q.set("scope", "name email");
    q.set("response_mode", "form_post");
  } else {
    q.set("scope", "read:user user:email");
  }
  return data(200, {
    authorizationUrl: cfg.auth + "?" + q.toString(),
    state,
    expiresAt: ts(expires),
  }, ctx.rid);
}

// Google sends `hd` only for Workspace accounts; employers may not sign in with a personal Google account.
const isWorkspaceAccount = (email: string | null, hostedDomain: string): boolean =>
  hostedDomain !== "" && !FREE_MAIL.has(hostedDomain) && email !== null && email.endsWith("@" + hostedDomain);

/** The redirect that ends a web sign-in: back to the client that started it, with a code or an error. */
export const backToClient = (ctx: Ctx, rec: Row) => (name: "code" | "error", value: string): Response => new Response(null, {
  status: 302,
  headers: {
    location: String(rec.final_uri || "push://auth/callback") + "?" + name + "=" + encodeURIComponent(value) + "&state=" + encodeURIComponent(String(rec.state)),
    "x-request-id": ctx.rid,
  },
});

export async function oauthCallback(ctx: Ctx): Promise<Response> {
  const provider = ctx.url.pathname.split("/")[4] || "";
  const cfg = providerCfg(ctx.env, provider);
  const code = ctx.url.searchParams.get("code") || "";
  const state = ctx.url.searchParams.get("state") || "";
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, account_type",
    [state]);
  if (!rec) {throw new HttpError(401, "UNAUTHENTICATED", "invalid state");}
  if (ctx.now.getTime() > Date.parse(String(rec.expires_at)) || String(rec.provider) !== provider) {
    throw new HttpError(401, "UNAUTHENTICATED", "state expired");
  }
  // The browser stands on this page, so from here on every end goes back to the client, never as JSON.
  const back = backToClient(ctx, rec);
  const failed = (step: string, error: unknown): Response => {
    console.error(`oauth ${provider} ${step} failed: ${errorForLog(error)}`);
    return back("error", "PROVIDER_ERROR");
  };
  const denied = ctx.url.searchParams.get("error");
  if (denied || !code) {return back("error", denied === "access_denied" ? "SIGN_IN_CANCELLED" : "PROVIDER_ERROR");}
  const fetchImpl = withTrace(ctx.traceId ?? ctx.rid, outside(ctx.deps.fetch ?? fetch, "signIn"));
  let access: string;
  try {
    const form = new URLSearchParams({
      client_id: cfg.id,
      client_secret: cfg.secret,
      code,
      redirect_uri: String(rec.redirect_uri),
      grant_type: "authorization_code",
    });
    const tokenRes = await fetchImpl(cfg.token, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const token = asRecord(await tokenRes.json()).access_token;
    if (!tokenRes.ok || typeof token !== "string" || !token) {throw new Error("exchange");}
    access = token;
  } catch (error) {
    return failed("token exchange", error);
  }
  const identityHeaders = { authorization: "Bearer " + access, accept: "application/json", "user-agent": "push-be" };
  let subject: string;
  let name: string;
  let email: string | null = null;
  let emailVerified = false;
  let hostedDomain = "";
  let picture: string | null;
  try {
    // GitHub's API rejects requests without a User-Agent (403); Workers' fetch sends none by default.
    const ident = await fetchImpl(cfg.user, { headers: identityHeaders });
    if (!ident.ok) {throw new Error("identity");}
    const body = asRecord(await ident.json());
    subject = textOf(body.sub) || ((body.id !== null && body.id !== undefined) ? String(body.id) : "");
    if (!subject) {throw new Error("subject");}
    name = maskSensitiveNumbers(textOf(body.name) || textOf(body.login) || textOf(body.email) || "user");
    picture = textOf(body.picture) || textOf(body.avatar_url) || null;
    if (provider === "google") {
      const raw = textOf(body.email).trim().toLowerCase();
      email = raw || null;
      emailVerified = body.email_verified === true && email !== null;
      hostedDomain = textOf(body.hd).trim().toLowerCase();
    }
  } catch (error) {
    return failed("identity fetch", error);
  }
  if (provider === "github") {
    const picked = await githubPrimaryEmail(fetchImpl, access);
    email = picked.email;
    emailVerified = picked.verified;
  }
  const accountType = rec.account_type === "EMPLOYER" ? "EMPLOYER" : "PERSONAL";
  if (provider === "google" && accountType === "EMPLOYER" && !isWorkspaceAccount(email, hostedDomain)) {
    return back("error", "EMPLOYER_WORKSPACE_REQUIRED");
  }
  const codeValue = randomToken();
  const expires = new Date(ctx.now.getTime() + EXCHANGE_MS).toISOString();
  const exchangeRow = [codeValue, null, String(rec.code_challenge), expires, ctx.now.toISOString(), provider, subject, email, emailVerified, name, accountType];
  await query(ctx.deps.query, INSERT_EXCHANGE_WITH_PICTURE, [...exchangeRow, picture])
    .catch((error: unknown) => {
      if (!isUndefinedColumn(error)) {throw error;}
      return query(ctx.deps.query, INSERT_EXCHANGE, exchangeRow);
    });
  return back("code", codeValue);
}
