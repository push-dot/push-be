import { strictObject } from "../body.ts";
import { isMissingRelation, one, query } from "../db.ts";
import { blocksOf } from "../document-content.ts";
import { HttpError, data, randomToken, requireUuid, sha256Hex } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { nil, notFound, loadDocument, loadMutable, loadVersion } from "./document-rows.ts";
import type { Row } from "./document-rows.ts";

const SHARE_TTL_DAYS = 30;

/** What a jsonb column or a JSON text holds once read. */
type Stored = string | number | boolean | object | null;

const sharingUnavailable = (): HttpError => new HttpError(404, "SHARING_UNAVAILABLE", "sharing unavailable");

const storedOf = (value: unknown): Stored => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (typeof value === "object" && value !== null)) {return value;}
  return null;
};

const jsonValue = (value: unknown): Stored => {
  if (typeof value !== "string" || value === "") {return storedOf(value);}
  try { return storedOf(JSON.parse(value)); } catch { return value; }
};

export const shareDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const raw = await ctx.request.text();
  let versionId = "";
  if (raw.trim()) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
    const body = strictObject(parsed, { versionId: { kind: "uuid" } });
    if (body.present.has("versionId")) {versionId = String(body.values.versionId);}
  }
  const doc = await loadMutable(ctx, id);
  const pinned = versionId || (nil(doc.latest_version_id) ? "" : String(doc.latest_version_id));
  if (!pinned) {throw notFound();}
  await loadVersion(ctx, id, pinned);
  const token = randomToken();
  const now = ts(ctx.now);
  const expiresAt = ts(new Date(ctx.now.getTime() + SHARE_TTL_DAYS * 86_400_000));
  try {
    // expires_at is created_at + 30 days, same as conversation shares (0071).
    await query(ctx.deps.query,
      `WITH revoked AS (
         UPDATE document_shares SET revoked_at = $6::timestamptz
         WHERE document_id = $2::uuid AND revoked_at IS NULL
         RETURNING id
       )
       INSERT INTO document_shares (id, document_id, version_id, token_hash, created_by, created_at, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::uuid, $6::timestamptz, $6::timestamptz + interval '30 days')`,
      [crypto.randomUUID(), id, pinned, await sha256Hex(token), ctx.user.id, now]);
  } catch (error) {
    if (isMissingRelation(error)) {throw sharingUnavailable();}
    throw error;
  }
  return data(200, { token, path: `/api/v1/documents/shared/${token}`, versionId: pinned, createdAt: now, expiresAt }, ctx.rid);
};

export const revokeShare = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  await loadDocument(ctx, id);
  try {
    const row = await one(ctx.deps.query,
      `UPDATE document_shares SET revoked_at = $3::timestamptz
       WHERE document_id = $1::uuid AND created_by = $2::uuid AND revoked_at IS NULL
       RETURNING id`,
      [id, ctx.user.id, ts(ctx.now)]);
    return data(200, { revoked: Boolean(row) }, ctx.rid);
  } catch (error) {
    if (isMissingRelation(error)) {throw sharingUnavailable();}
    throw error;
  }
};

export const readShare = async (ctx: Ctx, token: string): Promise<Response> => {
  let row: Row | null;
  try {
    row = await one(ctx.deps.query,
      `SELECT d.title, d.kind, v.content, v.blocks
       FROM document_shares s
       JOIN document_versions v ON v.id = s.version_id
       JOIN documents d ON d.id = s.document_id
       WHERE s.token_hash = $1::text AND s.revoked_at IS NULL AND s.expires_at > $2::timestamptz AND d.status <> 'ARCHIVED'`,
      [await sha256Hex(token), ts(ctx.now)]);
  } catch (error) {
    if (isMissingRelation(error)) {throw sharingUnavailable();}
    throw error;
  }
  if (!row) {throw notFound();}
  return data(200, {
    title: String(row.title ?? ""),
    kind: String(row.kind),
    content: jsonValue(row.content),
    blocks: blocksOf(jsonValue(row.blocks)),
  }, ctx.rid);
};
