import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { masterKey, verifyPkce } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { tokenRequest } from "../google-oauth.ts";
import { HttpError, data, fieldError, noContent, randomToken } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { deleteImportedSources } from "../imported-sources.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { endOlderGoogle, revokeGoogle } from "../oauth-revocations.ts";
import { ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { cipher, open, seal } from "../token-seal.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { consentStatus, requireConnectionConsent, withdrawConnectionConsent } from "./connection-consents.ts";
import {
  DRIVE_SCOPE,
  FILE_ID_PATTERN,
  READABLE_TYPES,
  TOKEN_PURPOSE,
  countDriveFiles,
  importOneDriveFile,
  listDriveFiles,
  loadDriveConnection,
} from "./drive-files.ts";
import { errorForLog } from "../error-log.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const APP_REDIRECT = "push://integrations/drive/callback";
const CALLBACK_PATH = "/api/v1/integrations/drive/callback";
const STATE_PURPOSE = "GOOGLE_DRIVE";
const CODE_PURPOSE = "google_drive";
const STATE_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const MAX_PER_PICK = 20;
const MAX_FILES = 100;
const IMPORT_CONCURRENCY = 4;

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "google drive is not enabled");
const notConfigured = (): HttpError => new HttpError(503, "NOT_CONFIGURED", "google drive is not configured");
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const integrationRequired = (): HttpError => new HttpError(409, "INTEGRATION_REQUIRED", "google drive is not connected");
const needsReauthError = (): HttpError => new HttpError(409, "NEEDS_REAUTH", "google drive authorization expired");

const switchedOn = (ctx: Ctx): boolean => ctx.env.GOOGLE_DRIVE_ENABLED === "true";
// Removing a file and disconnecting ask neither.
const enabled = (ctx: Ctx): boolean => switchedOn(ctx) && termsApply(ctx);
const configured = (ctx: Ctx): boolean =>
  Boolean(ctx.env.GOOGLE_CLIENT_ID && ctx.env.GOOGLE_CLIENT_SECRET && ctx.env.TOKEN_ENCRYPTION_KEY);
const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));
const needsReauth = (value: unknown): boolean => value === true || value === "t";

const appRedirect = (params: Record<string, string>, rid: string): Response =>
  new Response(null, {
    status: 302,
    headers: { location: `${APP_REDIRECT}?${new URLSearchParams(params)}`, "x-request-id": rid },
  });

const errorRedirect = (reason: string, state: string, rid: string): Response =>
  appRedirect({ status: "error", reason, state }, rid);

export const driveConnect = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  await cipher(ctx);
  const { values } = await strictBody(ctx.request, {
    redirectUri: { kind: "str", required: true },
    codeChallenge: { kind: "str", required: true },
  });
  const redirectUri = String(values.redirectUri);
  if (redirectUri !== APP_REDIRECT) {throw fieldError("redirectUri", "not allowed");}
  const codeChallenge = String(values.codeChallenge);
  if (!codeChallenge) {throw fieldError("codeChallenge", "required");}
  await requireConnectionConsent(ctx, "drive");
  const state = randomToken();
  const callbackUrl = callbackOrigin(ctx, "google") + CALLBACK_PATH;
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query,
    "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1,'google',$2,$3,$4,$5,$6,$7,'GOOGLE_DRIVE')",
    [state, codeChallenge, callbackUrl, APP_REDIRECT, expiresAt, ts(ctx.now), ctx.user.id]);
  const params = new URLSearchParams({
    client_id: String(ctx.env.GOOGLE_CLIENT_ID),
    redirect_uri: callbackUrl,
    response_type: "code",
    state,
    scope: DRIVE_SCOPE,
    access_type: "offline",
    prompt: "consent",
    trigger_onepick: "true",
    allow_multiple: "true",
    mimetypes: READABLE_TYPES.join(","),
  });
  return data(200, { authorizationUrl: `${AUTH_URL}?${params.toString()}`, state, expiresAt }, ctx.rid);
};

/** picked_file_ids is comma/space separated; keep only well-formed unique ids. */
const pickedIds = (raw: string): Array<string> => [
  ...new Set(
    raw.split(/[\s,]+/)
      .map((id) => id.trim())
      .filter((id) => FILE_ID_PATTERN.test(id)),
  ),
];

export const driveCallback = async (ctx: Ctx): Promise<Response> => {
  // Public, so there is no user to ask about: driveConnect, which made the state, asked.
  if (!switchedOn(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  const key = await cipher(ctx);
  const state = ctx.url.searchParams.get("state") || "";
  const code = ctx.url.searchParams.get("code") || "";
  // One statement consumes the state, so two callbacks racing on it cannot both pass.
  const rec = await one(ctx.deps.query,
    "DELETE FROM oauth_states WHERE state = $1 RETURNING state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose",
    [state]);
  if (!rec) {throw unauthenticated("invalid state");}
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))
    || rec.purpose !== STATE_PURPOSE
    || rec.user_id === null
    || rec.user_id === undefined) {
    throw unauthenticated("state expired");
  }
  if (ctx.url.searchParams.get("error") || !code) {
    return errorRedirect("authorization_denied", state, ctx.rid);
  }
  const userId = String(rec.user_id);
  const ids = pickedIds(ctx.url.searchParams.get("picked_file_ids") ?? "");
  if (ids.length === 0) {return errorRedirect("no_files", state, ctx.rid);}
  if (ids.length > MAX_PER_PICK || ids.length + await countDriveFiles(ctx, userId) > MAX_FILES) {
    return errorRedirect("too_many_files", state, ctx.rid);
  }
  const tokens = await tokenRequest(ctx, {
    client_id: String(ctx.env.GOOGLE_CLIENT_ID),
    client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
    code,
    redirect_uri: String(rec.redirect_uri),
    grant_type: "authorization_code",
  }).catch(() => null);
  if (!tokens) {return errorRedirect("exchange_failed", state, ctx.rid);}
  if (!tokens.scope.split(/\s+/).includes(DRIVE_SCOPE)) {
    return errorRedirect("exchange_failed", state, ctx.rid);
  }
  const payload = JSON.stringify({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresIn: tokens.expiresIn,
    fileIds: ids,
  });
  const sealed = await seal(key, payload, userId, CODE_PURPOSE);
  const integrationCode = randomToken();
  await query(ctx.deps.query,
    "INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at, used_at, created_at) VALUES ($1,$2,$3,$4::jsonb,$5,NULL,$6)",
    [integrationCode, userId, rec.code_challenge, JSON.stringify({ ciphertext: sealed.ct, nonce: sealed.nonce }), addMs(ctx, CODE_TTL_MS), ts(ctx.now)]);
  return appRedirect({ code: integrationCode, state }, ctx.rid);
};

const inBatches = async <T>(items: Array<T>, size: number, task: (item: T) => Promise<void>): Promise<void> => {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(task));
  }
};

const driveExchange = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  if (!configured(ctx)) {throw notConfigured();}
  const { values } = await strictBody(ctx.request, {
    code: { kind: "str", required: true },
    codeVerifier: { kind: "str", required: true },
  });
  await requireConnectionConsent(ctx, "drive");
  const key = await cipher(ctx);
  const code = String(values.code);
  const rec = await one(ctx.deps.query,
    "SELECT code, user_id, code_challenge, payload, expires_at, used_at FROM integration_codes WHERE code = $1",
    [code]);
  if (!rec) {throw unauthenticated("invalid code");}
  if ((rec.used_at !== null && rec.used_at !== undefined)
    || ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))) {
    throw unauthenticated("code expired or already used");
  }
  if (String(rec.user_id) !== ctx.user.id) {throw unauthenticated("code belongs to a different account");}
  const verifier = String(values.codeVerifier);
  if (!verifier || !(await verifyPkce(verifier, String(rec.code_challenge)))) {
    throw unauthenticated("pkce verification failed");
  }
  let payload: JsonObject;
  try {
    const bundle = asJsonObject(rec.payload);
    payload = asJsonObject(JSON.parse(
      await open(key, bundle.ciphertext, bundle.nonce, ctx.user.id, CODE_PURPOSE),
    ));
  } catch {
    // A code sealed for another integration (Calendar) never opens here.
    throw unauthenticated("invalid code");
  }
  const accessToken = typeof payload.accessToken === "string" ? payload.accessToken : "";
  if (!accessToken) {throw unauthenticated("invalid code");}
  const refreshToken = typeof payload.refreshToken === "string" ? payload.refreshToken : "";
  const expiresIn = Number(payload.expiresIn ?? 0);
  const fileIds = (Array.isArray(payload.fileIds) ? payload.fileIds : [])
    .filter((id): id is string => typeof id === "string" && FILE_ID_PATTERN.test(id));
  const now = ts(ctx.now);
  const marked = await query(ctx.deps.query,
    "UPDATE integration_codes SET used_at = $2, payload = '{}'::jsonb WHERE code = $1 AND used_at IS NULL", [code, now]);
  if (!marked.rowCount) {throw unauthenticated("code expired or already used");}
  const access = await seal(key, accessToken, ctx.user.id, TOKEN_PURPOSE);
  const refresh = refreshToken ? await seal(key, refreshToken, ctx.user.id, TOKEN_PURPOSE) : null;
  const expiresAt = expiresIn > 0
    ? formatJsonTimestamp(new Date(ctx.now.getTime() + expiresIn * 1000))
    : null;
  const work = async (q: Query): Promise<void> => {
    await query(q,
      `INSERT INTO google_drive_connections
         (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, token_expires_at, needs_reauth, created_at, updated_at)
       VALUES ($1, decode($2,'base64'), decode($3,'base64'), decode($4,'base64'), decode($5,'base64'), $6, false, $7, $7)
       ON CONFLICT (user_id) DO UPDATE SET
         access_ciphertext = EXCLUDED.access_ciphertext,
         access_nonce = EXCLUDED.access_nonce,
         refresh_ciphertext = COALESCE(EXCLUDED.refresh_ciphertext, google_drive_connections.refresh_ciphertext),
         refresh_nonce = COALESCE(EXCLUDED.refresh_nonce, google_drive_connections.refresh_nonce),
         token_expires_at = EXCLUDED.token_expires_at,
         needs_reauth = false,
         updated_at = EXCLUDED.updated_at`,
      [ctx.user.id, access.ct, access.nonce, refresh?.ct ?? null, refresh?.nonce ?? null, expiresAt, now]);
    for (const fileId of fileIds) {
      await query(q,
        `INSERT INTO google_drive_files (user_id, file_id, name, mime_type, status, picked_at, updated_at)
         VALUES ($1, $2, '', '', 'IMPORTING', $3, $3)
         ON CONFLICT (user_id, file_id) DO UPDATE SET
           status = 'IMPORTING', picked_at = EXCLUDED.picked_at, updated_at = EXCLUDED.updated_at`,
        [ctx.user.id, fileId, now]);
    }
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  await inBatches(fileIds, IMPORT_CONCURRENCY, async (fileId) => {
    try {
      await importOneDriveFile(ctx, fileId);
    } catch (error) {
      console.error(`drive file not imported: ${errorForLog(error)}`);
    }
  });
  return data(200, { files: await listDriveFiles(ctx, fileIds) }, ctx.rid);
};

const driveStatus = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx) || !configured(ctx)) {
    return data(200, { enabled: false, connected: false, needsReauth: false, files: [], ...await consentStatus(ctx, "drive") }, ctx.rid);
  }
  const [connection, files, consent] = await Promise.all([loadDriveConnection(ctx), listDriveFiles(ctx), consentStatus(ctx, "drive")]);
  const reconnect = connection !== null && needsReauth(connection.needs_reauth);
  return data(200, {
    enabled: true,
    connected: connection !== null && !reconnect,
    needsReauth: reconnect,
    files,
    ...consent,
  }, ctx.rid);
};

const deleteDriveFile = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  if (!FILE_ID_PATTERN.test(idRaw)) {throw fieldError("fileId", "must be a Drive file id");}
  const picked = await one(ctx.deps.query,
    "SELECT 1 FROM google_drive_files WHERE user_id = $1 AND file_id = $2", [ctx.user.id, idRaw]);
  if (!picked) {throw notFound();}
  const work = async (q: Query): Promise<void> => {
    await query(q,
      "DELETE FROM sources WHERE user_id = $1 AND origin = 'GOOGLE_DRIVE' AND external_id = $2",
      [ctx.user.id, idRaw]);
    await query(q, "DELETE FROM google_drive_files WHERE user_id = $1 AND file_id = $2", [ctx.user.id, idRaw]);
  };
  await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "drive.file_removed",
    trigger: "user",
    step: "deleteDriveFile",
    actor: { kind: "user", userId: ctx.user.id },
    args: {},
  });
  return noContent(ctx.rid);
};

const disconnectDrive = async (ctx: Ctx): Promise<Response> => {
  // No flag check: a user can always remove a connection and the data it imported.
  const connection = await one(ctx.deps.query,
    `SELECT encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce,
            encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce
     FROM google_drive_connections WHERE user_id = $1`,
    [ctx.user.id]);
  if (!connection) {
    await query(ctx.deps.query, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(ctx.deps.query, ctx.user.id, "drive", ctx.now);
    return noContent(ctx.rid);
  }
  const sealed = connection.refresh_ciphertext && connection.refresh_nonce
    ? { ct: String(connection.refresh_ciphertext), nonce: String(connection.refresh_nonce) }
    : { ct: String(connection.access_ciphertext), nonce: String(connection.access_nonce) };
  const revocationId = crypto.randomUUID();
  const work = async (q: Query): Promise<number> => {
    await query(q,
      "INSERT INTO oauth_revocations (id, user_id, provider, token_ciphertext, token_nonce, attempts, next_attempt_at, created_at) VALUES ($1,$2,'google',decode($3,'base64'),decode($4,'base64'),0,$5,$6)",
      [revocationId, ctx.user.id, sealed.ct, sealed.nonce, addMs(ctx, 3_600_000), ts(ctx.now)]);
    const deleted = await deleteImportedSources(q, ctx.user.id, "GOOGLE_DRIVE");
    await query(q, "DELETE FROM google_drive_files WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM google_drive_connections WHERE user_id = $1", [ctx.user.id]);
    await query(q, "DELETE FROM integration_codes WHERE user_id = $1", [ctx.user.id]);
    await withdrawConnectionConsent(q, ctx.user.id, "drive", ctx.now);
    return deleted;
  };
  const deleted = await (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work);
  const calendar = await one(ctx.deps.query,
    "SELECT 1 FROM google_integrations WHERE user_id = $1", [ctx.user.id]);
  if (!calendar) {
    // This was the last Google connection: older waiting revocations become due now.
    await query(ctx.deps.query,
      "UPDATE oauth_revocations SET next_attempt_at = $3 WHERE user_id = $1 AND provider = 'google' AND id <> $2",
      [ctx.user.id, revocationId, ts(ctx.now)]);
    let token: string | null = null;
    try {
      const key = ctx.env.TOKEN_ENCRYPTION_KEY ? await masterKey(ctx.env.TOKEN_ENCRYPTION_KEY) : null;
      if (key) {token = await open(key, sealed.ct, sealed.nonce, ctx.user.id, TOKEN_PURPOSE);}
    } catch {
      token = null;
    }
    if (token !== null && await revokeGoogle(ctx.deps.fetch ?? fetch, token)) {
      await query(ctx.deps.query, "DELETE FROM oauth_revocations WHERE id = $1", [revocationId]);
    }
    await endOlderGoogle(ctx.deps, ctx.env, ctx.now, ctx.user.id, revocationId);
  }
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "drive.disconnected",
    trigger: "user",
    step: "disconnectDrive",
    actor: { kind: "user", userId: ctx.user.id },
    args: { deleted },
  });
  return noContent(ctx.rid);
};

const importDriveFile = async (ctx: Ctx): Promise<Response> => {
  if (!enabled(ctx)) {throw featureOff();}
  const { values } = await strictBody(ctx.request, { fileId: { kind: "str", required: true } });
  const fileId = String(values.fileId).trim();
  if (!FILE_ID_PATTERN.test(fileId)) {throw fieldError("fileId", "must be a Drive file id");}
  const picked = await one(ctx.deps.query,
    "SELECT 1 FROM google_drive_files WHERE user_id = $1 AND file_id = $2", [ctx.user.id, fileId]);
  if (!picked) {throw notFound();}
  const connection = await loadDriveConnection(ctx);
  if (!connection) {throw integrationRequired();}
  if (needsReauth(connection.needs_reauth)) {throw needsReauthError();}
  await requireConnectionConsent(ctx, "drive");
  const imported = await importOneDriveFile(ctx, fileId);
  if (!imported) {throw notFound();}
  return data(200, imported, ctx.rid);
};

export const isDriveCallback = (method: string, path: string): boolean =>
  method === "GET" && path === CALLBACK_PATH;

export const dispatchDrive = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/integrations/drive/connect" && method === "POST") {return driveConnect(ctx);}
  if (isDriveCallback(method, path)) {return driveCallback(ctx);}
  if (path === "/api/v1/integrations/drive/exchange" && method === "POST") {return driveExchange(ctx);}
  if (path === "/api/v1/integrations/drive/import" && method === "POST") {return importDriveFile(ctx);}
  const file = path.match(/^\/api\/v1\/integrations\/drive\/files\/([^/]+)$/);
  if (file && method === "DELETE") {return deleteDriveFile(ctx, file[1]);}
  if (path === "/api/v1/integrations/drive" && method === "GET") {return driveStatus(ctx);}
  if (path === "/api/v1/integrations/drive" && method === "DELETE") {return disconnectDrive(ctx);}
  return null;
};
