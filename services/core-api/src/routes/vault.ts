/**
 * The secure input vault, stage 1. Two surfaces:
 *  - /api/v1/vault/*: the app (a user's bearer token). It saves what the user typed into a secure card,
 *    answers a secret-use card, and lists and deletes what the user owns.
 *  - /api/v1/internal/vault/*: the AI service (act-as). It opens a card, asks if a secret exists and, from the
 *    browser fill step only, reveals one. Reveal is the only path in the whole API that returns a value.
 * A value is never logged, never put in an error and never stored outside vault_secrets.
 */

import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { HttpError, data, fieldError, noContent, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { refuseSwitchedOff } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { dataKeyOf, openFields, sealFields, secretAad } from "../vault/crypto.ts";
import type { SecretFields } from "../vault/crypto.ts";
import { refusedValue, urlMatchesDomain } from "../vault/guards.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { isJsonObject, readObject } from "./recruiting-shared.ts";
import { oneOf, KINDS, MODES, siteOf, payloadSite, refused, kekOf, LIST_LIMIT, inTransaction } from "./vault-shared.ts";
import type { SecretKind } from "./vault-shared.ts";
import { pendingRequest, REQUEST_MS, answered, claim, resumeRun, createRequest, secretStatus, cancelRequest, answerSecretUse, listRequests } from "./vault-requests.ts";
import { saveSiteSession, readSiteSession, deleteSiteSession, listSites, deleteSite } from "./vault-sites.ts";

const SECRETS = "/api/v1/vault/secrets";
const INTERNAL = "/api/v1/internal/vault/";
const REVEAL_WINDOW_MS = 5 * 60 * 1000;

// What each kind may carry. The first name of each list is required.
const FIELDS: Record<SecretKind, ReadonlyArray<string>> = {
  login: ["password", "username"],
  otp: ["code"],
  secret: ["value"],
};
const FIELD_MAX = 2000;
const revealRefused = (code: string): HttpError => new HttpError(403, code, "the secret cannot be used here");

/** The calls that never go through the idempotency store: one holds a secret in its body, one returns a secret. */
export const skipsIdempotency = (method: string, path: string): boolean =>
  method === "POST" && (path === SECRETS || /^\/api\/v1\/internal\/vault\/secrets\/[^/]+\/reveal$/.test(path));

export const isVaultInternal = (path: string): boolean => path.startsWith(INTERNAL);

// ---------------------------------------------------------------- the app: secrets

const identityOf = (payload: JsonObject): boolean => payload.identity === true;

const fieldsOf = (raw: unknown, kind: SecretKind): SecretFields => {
  if (!isJsonObject(raw)) {throw fieldError("fields", "must be an object");}
  const names = FIELDS[kind];
  forbidExtra(raw, [...names]);
  const out: SecretFields = {};
  for (const name of names) {
    const value = raw[name];
    if (value === undefined || value === null || value === "") {
      if (name === names[0]) {throw fieldError(`fields.${name}`, "is required");}
      continue;
    }
    if (typeof value !== "string" || value.length > FIELD_MAX) {throw fieldError(`fields.${name}`, `must be a string of at most ${FIELD_MAX} characters`);}
    out[name] = value;
  }
  return out;
};

const saveSecret = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["requestId", "kind", "site", "mode", "fields", "identityConsent"]);
  const kind = oneOf(KINDS, body.kind, "kind");
  const mode = oneOf(MODES, body.mode, "mode");
  const site = siteOf(body.site, "site");
  const fields = fieldsOf(body.fields, kind);
  const req = await pendingRequest(ctx, body.requestId, ["SECURE_INPUT"]);
  // The card the AI opened says what it asks for; the app may not answer with something else.
  const asked = req.payload;
  if (asked.kind !== kind) {throw fieldError("kind", "does not match the request");}
  if (asked.mode !== mode) {throw fieldError("mode", "does not match the request");}
  const cardSite = payloadSite(asked);
  if (cardSite && (!site || site.domain !== cardSite.domain)) {throw fieldError("site.domain", "does not match the request");}
  const bound = site ?? cardSite;
  if (kind === "login" && !bound) {throw fieldError("site.domain", "is required for a login");}
  if (Object.values(fields).some(refusedValue)) {throw refused();}
  // An old card opened before D2 may still ask for an identity document; it is never saved.
  if (identityOf(asked)) {
    throw new HttpError(422, "IDENTITY_NOT_ACCEPTED", "identity documents are not accepted");
  }
  const domain = bound ? bound.domain : null;
  const label = typeof asked.label === "string" ? asked.label : "";
  const secretRef = crypto.randomUUID();
  const expiresAt = mode === "ephemeral" ? new Date(ctx.now.getTime() + REQUEST_MS).toISOString() : null;
  await answered(ctx, async (tx) => {
    const q = tx.deps.query;
    const dataKey = await dataKeyOf(q, kekOf(ctx), ctx.user.id, true);
    if (!dataKey) {throw new HttpError(500, "INTERNAL", "internal error");}
    const sealed = await sealFields(dataKey.key, dataKey.version, secretAad(ctx.user.id, secretRef, kind, domain), fields);
    // One login per site: a new one replaces the old.
    if (kind === "login") {await query(q, "DELETE FROM vault_secrets WHERE user_id = $1 AND kind = 'login' AND site_domain = $2", [ctx.user.id, domain]);}
    await query(q,
      "INSERT INTO vault_secrets (id, user_id, kind, label, site_domain, mode, ciphertext, nonce, key_version, identity, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, decode($7, 'base64'), decode($8, 'base64'), $9, $10, $11::timestamptz, $12::timestamptz)",
      [secretRef, ctx.user.id, kind, label, domain, mode, sealed.ciphertext, sealed.nonce, sealed.keyVersion, false, ctx.now.toISOString(), expiresAt]);
    if (kind === "login") {
      const loginSite = cardSite ?? bound;
      if (loginSite) {
        await query(q,
          "INSERT INTO site_logins (user_id, domain, name, method, connected_at) VALUES ($1, $2, $3, 'password', $4::timestamptz) ON CONFLICT (user_id, domain) DO UPDATE SET method = 'password', name = EXCLUDED.name",
          [ctx.user.id, loginSite.domain, loginSite.name, ctx.now.toISOString()]);
      }
    }
    await claim(q, ctx, req, "APPROVED", "done");
    await resumeRun(tx, req, { optionId: "done", secretRef });
  });
  return data(201, { secretRef, status: "saved" }, ctx.rid);
};

const SECRET_ITEMS = `SELECT s.id, s.kind, s.label, s.site_domain, s.mode, s.created_at, s.last_used_at, l.name AS site_name
  FROM vault_secrets s LEFT JOIN site_logins l ON l.user_id = s.user_id AND l.domain = s.site_domain
  WHERE s.user_id = $1 AND (s.expires_at IS NULL OR s.expires_at > $2::timestamptz)
  ORDER BY s.created_at DESC, s.id LIMIT ${LIST_LIMIT}`;

const secretItem = (row: Row): JsonObject => ({
  secretRef: String(row.id),
  kind: String(row.kind),
  label: String(row.label),
  site: row.site_domain === null || row.site_domain === undefined ? null : { domain: String(row.site_domain), name: String(row.site_name ?? row.site_domain) },
  mode: String(row.mode),
  createdAt: ts(row.created_at),
  lastUsedAt: ts(row.last_used_at),
});

const listSecrets = async (ctx: Ctx): Promise<Response> => {
  const rows = await query(ctx.deps.query, SECRET_ITEMS, [ctx.user.id, ctx.now.toISOString()]);
  return data(200, { items: rows.rows.map(secretItem) }, ctx.rid);
};

const deleteSecret = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const ref = requireUuid(refRaw, "secretRef");
  await query(ctx.deps.query, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2", [ref, ctx.user.id]);
  return noContent(ctx.rid);
};

const APPROVED_USE = `SELECT 1 AS ok FROM approvals WHERE user_id = $1 AND kind = 'SECRET_USE' AND status = 'APPROVED' AND option_id = 'approved'
  AND tool_args->>'secretRef' = $2 AND decided_at >= $3::timestamptz LIMIT 1`;

const SECRET_ROW = `SELECT id, kind, site_domain, mode, expires_at, key_version, encode(ciphertext, 'base64') AS ciphertext, encode(nonce, 'base64') AS nonce
  FROM vault_secrets WHERE id = $1 AND user_id = $2`;

/**
 * The only route that returns a value. Every refusal is a 403 with a code and no value. A secret is shown
 * only to the user it belongs to, with a SECRET_USE approval of the last 5 minutes, and a login only to the
 * host it is bound to.
 */
const revealSecret = async (ctx: Ctx, refRaw: string): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["url"]);
  const ref = refRaw.toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(ref)) {throw revealRefused("SECRET_NOT_FOUND");}
  const row = await one(ctx.deps.query, SECRET_ROW, [ref, ctx.user.id]);
  if (!row) {throw revealRefused("SECRET_NOT_FOUND");}
  const domain = row.site_domain === null || row.site_domain === undefined ? null : String(row.site_domain);
  if (row.expires_at !== null && row.expires_at !== undefined && Date.parse(String(row.expires_at)) <= ctx.now.getTime()) {
    await inTransaction(ctx)(async (q) => {
      await query(q, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2", [ref, ctx.user.id]);
      if (domain !== null) {
        await query(q, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
      }
    });
    throw revealRefused("SECRET_EXPIRED");
  }
  const approved = await one(ctx.deps.query, APPROVED_USE, [ctx.user.id, ref, new Date(ctx.now.getTime() - REVEAL_WINDOW_MS).toISOString()]);
  if (!approved) {throw revealRefused("SECRET_USE_NOT_APPROVED");}
  // A secret is injected only on the exact site it is bound to; one saved without a site is never shown.
  if (domain === null) {throw revealRefused("DOMAIN_REQUIRED");}
  if (typeof body.url !== "string" || !urlMatchesDomain(body.url, domain)) {throw revealRefused("DOMAIN_MISMATCH");}
  const kind = String(row.kind);
  const dataKey = await dataKeyOf(ctx.deps.query, kekOf(ctx), ctx.user.id, false);
  if (!dataKey) {throw revealRefused("SECRET_NOT_FOUND");}
  const fields = await openFields(dataKey.key, secretAad(ctx.user.id, ref, kind, domain), String(row.ciphertext), String(row.nonce));
  // One look for an ephemeral secret: the delete is the claim, so two reveals cannot both succeed.
  // K-25: its site cookies go in the same transaction, so nothing is left to replay.
  const spent = row.mode === "ephemeral"
    ? await inTransaction(ctx)(async (q) => {
        const gone = await one(q, "DELETE FROM vault_secrets WHERE id = $1 AND user_id = $2 RETURNING id", [ref, ctx.user.id]);
        if (gone) {
          await query(q, "DELETE FROM site_sessions WHERE user_id = $1 AND domain = $2", [ctx.user.id, domain]);
        }
        return gone;
      })
    : await one(ctx.deps.query, "UPDATE vault_secrets SET last_used_at = $3::timestamptz WHERE id = $1 AND user_id = $2 RETURNING id", [ref, ctx.user.id, ctx.now.toISOString()]);
  if (!spent) {throw revealRefused("SECRET_NOT_FOUND");}
  const res = data(200, { fields }, ctx.rid);
  res.headers.set("cache-control", "no-store");
  return res;
};

export const dispatchVaultInternal = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  refuseSwitchedOff(ctx, method, path);
  if (method === "POST" && path === `${INTERNAL}requests`) {return createRequest(ctx);}
  const status = path.match(/^\/api\/v1\/internal\/vault\/secrets\/([^/]+)\/status$/);
  if (method === "GET" && status) {return secretStatus(ctx, status[1]);}
  const reveal = path.match(/^\/api\/v1\/internal\/vault\/secrets\/([^/]+)\/reveal$/);
  if (method === "POST" && reveal) {return revealSecret(ctx, reveal[1]);}
  const siteSession = path.match(/^\/api\/v1\/internal\/vault\/site-sessions\/([^/]+)$/);
  if (siteSession) {
    if (method === "PUT") {return saveSiteSession(ctx, siteSession[1]);}
    if (method === "GET") {return readSiteSession(ctx, siteSession[1]);}
    if (method === "DELETE") {return deleteSiteSession(ctx, siteSession[1]);}
  }
  return null;
};

export const dispatchVault = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (!path.startsWith("/api/v1/vault/")) {return null;}
  if (path === SECRETS) {
    if (method === "POST") {return saveSecret(ctx);}
    if (method === "GET") {return listSecrets(ctx);}
  }
  if (method === "POST" && path === `${SECRETS}/cancel`) {return cancelRequest(ctx);}
  const secret = path.match(/^\/api\/v1\/vault\/secrets\/([^/]+)$/);
  if (method === "DELETE" && secret) {return deleteSecret(ctx, secret[1]);}
  if (method === "GET" && path === "/api/v1/vault/sites") {return listSites(ctx);}
  const site = path.match(/^\/api\/v1\/vault\/sites\/([^/]+)$/);
  if (method === "DELETE" && site) {return deleteSite(ctx, site[1]);}
  if (method === "POST" && path === "/api/v1/vault/secret-use") {return answerSecretUse(ctx);}
  if (method === "GET" && path === "/api/v1/vault/requests") {return listRequests(ctx);}
  return null;
};

/**
 * The hourly sweep: an ephemeral secret nobody revealed is gone after its 10 minutes, together
 * with the site cookies it could have used (K-25).
 */
export const purgeEphemeral = async (run: Query, now: Date): Promise<void> => {
  await query(run,
    `WITH expired AS (
       SELECT user_id, site_domain FROM vault_secrets
       WHERE mode = 'ephemeral' AND expires_at IS NOT NULL AND expires_at <= $1::timestamptz
     ), cookies AS (
       DELETE FROM site_sessions s USING expired e
       WHERE s.user_id = e.user_id AND s.domain = e.site_domain
     )
     DELETE FROM vault_secrets WHERE expires_at IS NOT NULL AND expires_at <= $1::timestamptz`,
    [now.toISOString()]);
};
