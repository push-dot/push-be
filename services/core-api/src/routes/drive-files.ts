import { outside } from "../outside.ts";
import { auditActorFromRequest, recordAuditEvent } from "../audit.ts";
import { masterKey } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { InvalidGrant, tokenRequest } from "../google-oauth.ts";
import { HttpError } from "../http.ts";
import { asJsonObject } from "../json.ts";
import { storeImportedSource } from "../imported-sources.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { ts } from "../page.ts";
import { formatJsonTimestamp } from "../time.ts";
import { open, seal } from "../token-seal.ts";
import { requestLang, said } from "../reply-lang.ts";
import type { Ctx } from "../types.ts";

const DRIVE_API = "https://www.googleapis.com/drive/v3/files/";
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_DOC = "application/vnd.google-apps.document";
export const READABLE_TYPES = [GOOGLE_DOC, "text/plain", "text/markdown", "text/csv", "application/json"];
export const TOKEN_PURPOSE = "google";
const MAX_TEXT = 1_000_000;
const MAX_BYTES = 4_000_000;
const STALE_IMPORT_MS = 10 * 60 * 1000;
export const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{5,200}$/;

const CONNECTION_COLS = "encode(access_ciphertext, 'base64') AS access_ciphertext, encode(access_nonce, 'base64') AS access_nonce, encode(refresh_ciphertext, 'base64') AS refresh_ciphertext, encode(refresh_nonce, 'base64') AS refresh_nonce, token_expires_at, needs_reauth";

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const integrationRequired = (): HttpError => new HttpError(409, "INTEGRATION_REQUIRED", "google drive is not connected");
const needsReauthError = (): HttpError => new HttpError(409, "NEEDS_REAUTH", "google drive authorization expired");
const providerError = (message: string): HttpError => new HttpError(502, "PROVIDER_ERROR", message);

const needsReauth = (value: unknown): boolean => value === true || value === "t";

export type DriveConnection = {
  access_ciphertext?: unknown;
  access_nonce?: unknown;
  refresh_ciphertext?: unknown;
  refresh_nonce?: unknown;
  token_expires_at?: unknown;
  needs_reauth?: unknown;
};

export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  status: string;
  sourceId: string | null;
  pickedAt: string;
};

export type ImportedDriveFile = {
  sourceId: string;
  title: string;
  text: string;
};

export const loadDriveConnection = async (ctx: Ctx): Promise<DriveConnection | null> =>
  one(ctx.deps.query, `SELECT ${CONNECTION_COLS} FROM google_drive_connections WHERE user_id = $1`, [ctx.user.id]);

/**
 * The Drive access token. Expired tokens refresh once, guarded by the old access ciphertext so
 * two concurrent imports cannot overwrite a newer token (like notionFetch). A rejected refresh
 * marks the connection for reconnect.
 */
const driveAccessToken = async (ctx: Ctx, connection: DriveConnection): Promise<string> => {
  if (needsReauth(connection.needs_reauth)) {throw needsReauthError();}
  const key = await masterKey(String(ctx.env.TOKEN_ENCRYPTION_KEY || ""));
  const token = await open(key, connection.access_ciphertext, connection.access_nonce, ctx.user.id, TOKEN_PURPOSE);
  const expires = (connection.token_expires_at === null || connection.token_expires_at === undefined)
    ? null
    : Date.parse(String(ts(connection.token_expires_at)));
  if (expires === null || ctx.now.getTime() <= expires - 60_000 || !connection.refresh_ciphertext) {
    return token;
  }
  const refresh = await open(key, connection.refresh_ciphertext, connection.refresh_nonce, ctx.user.id, TOKEN_PURPOSE);
  let fresh;
  try {
    fresh = await tokenRequest(ctx, {
      client_id: String(ctx.env.GOOGLE_CLIENT_ID),
      client_secret: String(ctx.env.GOOGLE_CLIENT_SECRET),
      refresh_token: refresh,
      grant_type: "refresh_token",
    });
  } catch (error) {
    if (!(error instanceof InvalidGrant)) {throw providerError("could not refresh the Drive token");}
    await query(ctx.deps.query,
      "UPDATE google_drive_connections SET needs_reauth = true, updated_at = $3 WHERE user_id = $1 AND access_ciphertext = decode($2, 'base64')",
      [ctx.user.id, connection.access_ciphertext, ts(ctx.now)]);
    throw needsReauthError();
  }
  const sealed = await seal(key, fresh.accessToken, ctx.user.id, TOKEN_PURPOSE);
  const expiresAt = fresh.expiresIn > 0
    ? formatJsonTimestamp(new Date(ctx.now.getTime() + fresh.expiresIn * 1000))
    : null;
  await query(ctx.deps.query,
    `UPDATE google_drive_connections SET access_ciphertext = decode($2, 'base64'), access_nonce = decode($3, 'base64'),
       token_expires_at = COALESCE($4, token_expires_at), needs_reauth = false, updated_at = $5
     WHERE user_id = $1 AND access_ciphertext = decode($6, 'base64')`,
    [ctx.user.id, sealed.ct, sealed.nonce, expiresAt, ts(ctx.now), connection.access_ciphertext]);
  connection.access_ciphertext = sealed.ct;
  connection.access_nonce = sealed.nonce;
  connection.needs_reauth = false;
  if (expiresAt !== null) {connection.token_expires_at = expiresAt;}
  return fresh.accessToken;
};

const readText = async (ctx: Ctx, token: string, fileId: string, mimeType: string): Promise<string> => {
  const http = outside(ctx.deps.fetch ?? fetch, "download");
  const url = mimeType === GOOGLE_DOC
    ? `${DRIVE_API}${encodeURIComponent(fileId)}/export?mimeType=text/plain`
    : `${DRIVE_API}${encodeURIComponent(fileId)}?alt=media`;
  const res = await http(url, { headers: { authorization: "Bearer " + token } });
  if (res.status === 404 || res.status === 403) {throw notFound();}
  if (!res.ok) {throw providerError("could not read the Drive file");}
  return (await res.text()).slice(0, MAX_TEXT);
};

const markFailed = async (ctx: Ctx, fileId: string, name: string | null, mimeType: string | null): Promise<void> => {
  await query(ctx.deps.query,
    `UPDATE google_drive_files SET status = 'FAILED', name = COALESCE($3, name),
       mime_type = COALESCE($4, mime_type), updated_at = $5
     WHERE user_id = $1 AND file_id = $2 AND status = 'IMPORTING'`,
    [ctx.user.id, fileId, name, mimeType, ts(ctx.now)]);
};

/**
 * Read one picked file and store it as a RAG source. Returns null when the user removed the
 * row while the read was in flight. Any other failure rethrows and marks a first read FAILED; a file
 * read before stays READY, because its text is still there.
 */
export const importOneDriveFile = async (ctx: Ctx, fileId: string): Promise<ImportedDriveFile | null> => {
  let name: string | null = null;
  let mimeType: string | null = null;
  try {
    const connection = await loadDriveConnection(ctx);
    if (!connection) {throw integrationRequired();}
    const token = await driveAccessToken(ctx, connection);
    const http = outside(ctx.deps.fetch ?? fetch, "google");
    const metaRes = await http(
      `${DRIVE_API}${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,webViewLink`,
      { headers: { authorization: "Bearer " + token } },
    );
    if (metaRes.status === 404 || metaRes.status === 403) {throw notFound();}
    if (!metaRes.ok) {throw providerError("could not read the Drive file");}
    const meta = asJsonObject(await metaRes.json().catch(() => ({})));
    name = typeof meta.name === "string" ? meta.name : "";
    mimeType = typeof meta.mimeType === "string" ? meta.mimeType : "";
    if (!READABLE_TYPES.includes(mimeType)) {
      throw new HttpError(415, "UNSUPPORTED_FILE", "only text and Google Docs files can be imported");
    }
    const size = Number(meta.size ?? 0);
    if (Number.isFinite(size) && size > MAX_BYTES) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "the Drive file is too large to import");
    }
    const text = await readText(ctx, token, fileId, mimeType);
    const lang = requestLang(ctx);
    const title = name.trim() || said({ ko: "Drive 파일", en: "Drive file" }, lang);
    const url = typeof meta.webViewLink === "string" ? meta.webViewLink : null;
    const work = async (q: Query): Promise<string | null> => {
      const picked = await one(q,
        "SELECT 1 FROM google_drive_files WHERE user_id = $1 AND file_id = $2 FOR UPDATE",
        [ctx.user.id, fileId]);
      if (!picked) {return null;}
      const sourceId = await storeImportedSource(q, {
        userId: ctx.user.id,
        provider: "GOOGLE_DRIVE",
        externalId: fileId,
        title,
        text,
        url,
        now: ctx.now,
        untitled: said({ ko: "제목 없음", en: "Untitled" }, lang),
      });
      // sources has no UPDATE trigger for ocr_text: drop the old index rows so ingest rebuilds them.
      await query(q, "DELETE FROM rag_nodes WHERE source_type = 'source' AND source_id = $1", [sourceId]);
      await query(q,
        `UPDATE google_drive_files SET name = $3, mime_type = $4, status = 'READY', updated_at = $5
         WHERE user_id = $1 AND file_id = $2`,
        [ctx.user.id, fileId, name, mimeType, ts(ctx.now)]);
      await enqueueIngest({ ...ctx, deps: { ...ctx.deps, query: q } }, { sourceId }, true);
      return sourceId;
    };
    const sourceId = await kickAfterCommit(() => (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work));
    if (sourceId === null) {return null;}
    const actor = auditActorFromRequest(ctx.request, ctx.user.id);
    await recordAuditEvent(ctx.deps.query, {
      eventCode: "drive.imported",
      trigger: actor.kind,
      step: "importDriveFile",
      actor,
      targetId: sourceId,
      args: {},
    });
    return { sourceId, title, text: text.slice(0, 20_000) };
  } catch (error) {
    await markFailed(ctx, fileId, name, mimeType);
    throw error;
  }
};

const fileFromRow = (row: Row, now: Date): DriveFile => {
  const pickedAt = ts(row.picked_at) ?? "";
  let status = String(row.status);
  if (status === "IMPORTING" && now.getTime() - Date.parse(pickedAt) > STALE_IMPORT_MS) {status = "FAILED";}
  return {
    id: String(row.file_id),
    name: String(row.name ?? ""),
    mimeType: String(row.mime_type ?? ""),
    status,
    sourceId: (row.source_id === null || row.source_id === undefined) ? null : String(row.source_id),
    pickedAt,
  };
};

const FILE_COLS = "f.file_id, f.name, f.mime_type, f.status, f.picked_at, s.id AS source_id";
const FILE_FROM = "FROM google_drive_files f LEFT JOIN sources s ON s.user_id = f.user_id AND s.origin = 'GOOGLE_DRIVE' AND s.external_id = f.file_id";

/** Newest pick first. A stale IMPORTING row reads as FAILED without a write. */
export const listDriveFiles = async (ctx: Ctx, only?: ReadonlyArray<string>): Promise<Array<DriveFile>> => {
  const rows = await query(ctx.deps.query,
    `SELECT ${FILE_COLS} ${FILE_FROM} WHERE f.user_id = $1 ORDER BY f.picked_at DESC, f.file_id`,
    [ctx.user.id]);
  const wanted = only ? new Set(only) : null;
  return rows.rows
    .filter((row) => !wanted || wanted.has(String(row.file_id)))
    .map((row) => fileFromRow(row, ctx.now));
};

export const countDriveFiles = async (ctx: Ctx, userId: string): Promise<number> => {
  const row = await one(ctx.deps.query,
    "SELECT count(*)::int AS n FROM google_drive_files WHERE user_id = $1", [userId]);
  return Number(row?.n ?? 0);
};