import { strictBody, strictObject } from "../body.ts";
import { isMissingRelation, isUnique, one, query } from "../db.ts";
import { blocksOf, computeQuality } from "../document-content.ts";
import { HttpError, data, fieldError, hashJson, pageBody, parseUuid, randomToken, requireUuid, sha256Hex } from "../http.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import { listPage, pageOf, pageResult, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import {
  DOC_COLS, nil, notFound, conflict, approvalRequired, approvalStale, str, documentDto, archivedDocumentDto,
  loadDocument, loadMutable, loadVersion, failedUpdate, verifyBlocks,
} from "./document-rows.ts";
import { createExport, listExports, recordExportResult } from "./document-exports.ts";
import { convertProfile, setBaseProfile } from "./document-profile.ts";
import type { Row } from "./document-rows.ts";
import {
  listVersions, getVersion, diffVersions, restoreVersion, createVersion, applyRevision, applyEdits,
} from "./document-versions.ts";

const KINDS = new Set(["RESUME", "PORTFOLIO", "COVER_LETTER", "CAREER_STATEMENT", "HUB_PROFILE"]);
const TEMPLATE_ALIASES = new Map([["CLASSIC", "SIMPLE"], ["COMPACT", "ATS"]]);
const TEMPLATES = new Set(["SIMPLE", "MODERN", "CREATIVE", "ATS", "CLASSIC", "COMPACT"]);
const TEMPLATE_MESSAGE = "must be SIMPLE, MODERN, CREATIVE, ATS, CLASSIC or COMPACT";
const SHARE_TTL_DAYS = 30;

/** What a jsonb column or a JSON text holds once read. */
type Stored = string | number | boolean | object | null;

const len = (value: string): number => Array.from(value).length;
const listFilters = (ctx: Ctx) => {
  const appRaw = ctx.url.searchParams.get("applicationId");
  let applicationId: string | null = null;
  if (appRaw) {
    applicationId = parseUuid(appRaw);
    if (!applicationId) {throw fieldError("applicationId", "must be a UUID");}
  }
  const kind = ctx.url.searchParams.get("kind") || null;
  if (kind !== null && !KINDS.has(kind)) {throw fieldError("kind", "unsupported kind");}
  return { applicationId, kind };
};

/** Own documents archived within 30 days, newest by updated_at. archivedAt and purgeAt are on these rows only. */
const listArchivedDocuments = async (ctx: Ctx): Promise<Response> => {
  const page = pageOf(ctx.url);
  const { applicationId, kind } = listFilters(ctx);
  const where = ["user_id = $1", "status = 'ARCHIVED'", "updated_at > now() - interval '30 days'"];
  const params: Array<unknown> = [ctx.user.id];
  for (const [value, column] of [[applicationId, "application_id"], [kind, "kind"]] as const) {
    if (value === null) {continue;}
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    where.push(`(updated_at, id) < ($${params.length - 1}, $${params.length})`);
  }
  params.push(page.limit + 1);
  const rows = await query(ctx.deps.query,
    `SELECT ${DOC_COLS}, updated_at + interval '30 days' AS purge_at FROM documents WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT $${params.length}`,
    params);
  const paged = pageResult(rows.rows, page.limit, (row) => ({ createdAt: row.updated_at, id: String(row.id) }));
  return pageBody(paged.items.map(archivedDocumentDto), paged.nextCursor, paged.hasMore, ctx.rid);
};

const listDocuments = async (ctx: Ctx): Promise<Response> => {
  const archived = ctx.url.searchParams.get("archived");
  if (archived !== null && archived !== "0" && archived !== "1") {throw fieldError("archived", "must be 0 or 1");}
  if (archived === "1") {return listArchivedDocuments(ctx);}
  const page = pageOf(ctx.url);
  const { applicationId, kind } = listFilters(ctx);
  const where = ["user_id = $1", "status <> 'ARCHIVED'"];
  const params: Array<unknown> = [ctx.user.id];
  for (const [value, column] of [[applicationId, "application_id"], [kind, "kind"]] as const) {
    if (value === null) {continue;}
    params.push(value);
    where.push(`${column} = $${params.length}`);
  }
  return listPage(ctx.deps.query, ctx.rid, DOC_COLS, "documents", where, params, page, documentDto);
};

const createDocument = async (ctx: Ctx): Promise<Response> => {
  const { values } = await strictBody(ctx.request, {
    applicationId: { kind: "uuid", nullable: true },
    title: { kind: "str", required: true },
    kind: { kind: "str", required: true },
    template: { kind: "str" },
    language: { kind: "str", required: true },
  });
  const applicationId = values.applicationId ?? null;
  if (applicationId !== null && !await one(ctx.deps.query, "SELECT id FROM applications WHERE id = $1 AND user_id = $2", [applicationId, ctx.user.id])) {throw notFound();}
  const title = String(values.title);
  const kind = String(values.kind);
  const template = String(values.template ?? "");
  if (len(title) < 1 || len(title) > 300) {throw fieldError("title", "title must be 1-300 characters");}
  if (!KINDS.has(kind)) {throw fieldError("kind", "must be RESUME, PORTFOLIO, COVER_LETTER, CAREER_STATEMENT or HUB_PROFILE");}
  if (!TEMPLATES.has(template)) {throw fieldError("template", TEMPLATE_MESSAGE);}
  const now = ts(ctx.now);
  const row = {
    id: crypto.randomUUID(), revision: 1, application_id: applicationId, title, kind,
    template: TEMPLATE_ALIASES.get(template) ?? template, language: String(values.language), status: "DRAFT",
    latest_version_id: null, finalized_version_id: null, created_at: now, updated_at: now,
  };
  await query(ctx.deps.query,
    `INSERT INTO documents (${DOC_COLS}) VALUES ($1,$2,1,$3,$4,$5,$6,$7,'DRAFT',NULL,NULL,$8,$8,NULL,NULL,NULL)`,
    [row.id, ctx.user.id, row.application_id, title, kind, row.template, row.language, now]);
  return data(201, documentDto(row), ctx.rid);
};

const getDocument = async (ctx: Ctx, idRaw: string): Promise<Response> =>
  data(200, documentDto(await loadDocument(ctx, requireUuid(idRaw, "id"))), ctx.rid);

const patchDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    title: { kind: "str", nullable: true },
    template: { kind: "str", nullable: true },
    language: { kind: "str", nullable: true },
  });
  const expected = Number(values.expectedRevision);
  const doc = await loadMutable(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  if (!nil(values.title)) {
    if (len(String(values.title)) < 1 || len(String(values.title)) > 300) {throw fieldError("title", "title must be 1-300 characters");}
    doc.title = values.title;
  }
  if (!nil(values.template)) {
    const template = String(values.template);
    if (!TEMPLATES.has(template)) {throw fieldError("template", TEMPLATE_MESSAGE);}
    const stored = TEMPLATE_ALIASES.get(template) ?? template;
    if (stored !== doc.template) {
      doc.template = stored;
      doc.finalized_version_id = null;
      if (doc.status === "FINALIZED") {doc.status = "DRAFT";}
    }
  }
  if (!nil(values.language)) {doc.language = values.language;}
  const now = ts(ctx.now);
  const updated = await one(ctx.deps.query,
    "UPDATE documents SET revision = revision + 1, title = $3, template = $4, language = $5, status = $6, latest_version_id = $7, finalized_version_id = $8, updated_at = $9 WHERE id = $1 AND user_id = $2 AND revision = $10 RETURNING id",
    [id, ctx.user.id, doc.title, doc.template, doc.language, doc.status, doc.latest_version_id ?? null, doc.finalized_version_id ?? null, now, expected]);
  if (!updated) {await failedUpdate(ctx, "documents", id);}
  return data(200, documentDto({ ...doc, revision: expected + 1, updated_at: now }), ctx.rid);
};

const reviewDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { versionId: { kind: "uuid", required: true } });
  await loadDocument(ctx, id);
  const version = await loadVersion(ctx, id, String(values.versionId));
  const blocks = blocksOf(version.blocks);
  await verifyBlocks(ctx, blocks);
  return data(200, { quality: computeQuality(blocks), blocks }, ctx.rid);
};

const finalizeDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    versionId: { kind: "uuid", required: true },
    approvalId: { kind: "uuid", required: true },
  });
  const expected = Number(values.expectedRevision);
  const versionId = String(values.versionId);
  const approvalId = String(values.approvalId);
  const doc = await loadMutable(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  const version = await loadVersion(ctx, id, versionId);
  const blocks = blocksOf(version.blocks);
  const evidenceIds = await verifyBlocks(ctx, blocks);
  for (const b of blocks) {if (b.claimStatus !== "SUPPORTED") {throw new HttpError(409, "UNSUPPORTED_CLAIM", "block " + b.id + " is " + b.claimStatus);}}
  const appId = nil(doc.application_id) ? null : String(doc.application_id);
  const uses = evidenceIds.length
    ? (await query(ctx.deps.query,
      "SELECT DISTINCT ON (target_id) target_id, status FROM approvals WHERE user_id = $1 AND kind = 'EVIDENCE_USE' AND application_id IS NOT DISTINCT FROM $2::uuid AND target_id IN (SELECT jsonb_array_elements_text($3::jsonb)::uuid) AND status IN ('APPROVED','PENDING') AND (expires_at IS NULL OR expires_at > $4) ORDER BY target_id, created_at DESC",
      [ctx.user.id, appId, JSON.stringify(evidenceIds), ts(ctx.now)])).rows
    : [];
  const latestUse = new Map(uses.map((row) => [String(row.target_id), String(row.status)]));
  const unapproved = evidenceIds.find((eid) => latestUse.get(eid) !== "APPROVED");
  if (unapproved) {throw approvalRequired("EVIDENCE_USE approval required for evidence " + unapproved);}
  const approval = await one(ctx.deps.query,
    "SELECT revision, kind, application_id, target_id, payload_hash, status, expires_at FROM approvals WHERE id = $1 AND user_id = $2",
    [approvalId, ctx.user.id]);
  if (!approval) {throw approvalRequired("approval not found");}
  if (approval.kind !== "DOCUMENT_FINALIZE" || str(approval.application_id) !== appId || String(approval.target_id) !== versionId) {
    throw approvalRequired("approval does not cover this target");
  }
  if (!nil(approval.expires_at) && ctx.now.getTime() > Date.parse(String(ts(approval.expires_at)))) {throw approvalRequired("approval expired");}
  if (approval.status !== "APPROVED") {throw approvalRequired("approval is not approved");}
  const hash = await hashJson({ kind: "DOCUMENT_FINALIZE", versionId, content: version.content, blocks });
  if (approval.payload_hash !== hash) {throw approvalStale("approved content has changed");}
  const now = ts(ctx.now);
  // The document row is locked before the approval is used, so a change made meanwhile is seen and nothing is written.
  const done = await one(ctx.deps.query,
    `WITH ap AS (UPDATE approvals SET revision = revision + 1, status = 'CONSUMED', consumed_at = $3, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND revision = $4
         AND EXISTS (SELECT 1 FROM documents WHERE id = $5 AND user_id = $2 AND revision = $6 FOR NO KEY UPDATE) RETURNING id),
     doc AS (UPDATE documents SET revision = revision + 1, status = 'FINALIZED', finalized_version_id = $7, updated_at = $3
       FROM ap WHERE documents.id = $5 AND documents.user_id = $2 AND documents.revision = $6 RETURNING documents.id),
     ev AS (INSERT INTO application_events (id, user_id, application_id, type, payload, created_at)
       SELECT $8, $2, $9::uuid, 'DOCUMENT_FINALIZED', $10::jsonb, $3 FROM doc WHERE $9::uuid IS NOT NULL)
     SELECT id FROM doc`,
    [approvalId, ctx.user.id, now, Number(approval.revision), id, expected, versionId, crypto.randomUUID(), appId,
      JSON.stringify({ documentId: id, versionId })]);
  if (!done) {
    const latest = await loadDocument(ctx, id);
    if (Number(latest.revision) !== expected) {throw conflict(latest.revision);}
    await failedUpdate(ctx, "approvals", approvalId);
  }
  return data(200, documentDto({ ...doc, revision: expected + 1, status: "FINALIZED", finalized_version_id: versionId, updated_at: now }), ctx.rid);
};

const archiveDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { expectedRevision: { kind: "int", required: true } });
  const expected = Number(values.expectedRevision);
  const doc = await loadDocument(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  if (doc.status === "ARCHIVED") {return data(200, documentDto(doc), ctx.rid);}
  if (!(await archiveDoc(ctx, id, expected))) {await failedUpdate(ctx, "documents", id);}
  return data(200, documentDto({ ...doc, revision: expected + 1, status: "ARCHIVED", updated_at: ts(ctx.now) }), ctx.rid);
};

/**
 * Archives the caller's live document. With `revision` null there is no revision check, as for the materials
 * delete. False when nothing moved: no such live document, or another revision.
 */
export const archiveDoc = async (ctx: Ctx, id: string, revision: number | null): Promise<boolean> =>
  (await one(ctx.deps.query,
    `UPDATE documents SET revision = revision + 1, status = 'ARCHIVED', updated_at = $3
     WHERE id = $1 AND user_id = $2 AND status <> 'ARCHIVED' AND ($4::bigint IS NULL OR revision = $4) RETURNING id`,
    [id, ctx.user.id, ts(ctx.now), revision])) !== null;

/**
 * Brings back the caller's archived document: finalized when it has a finalized version, else a draft. Archiving
 * dropped its search nodes, so it is read again. Its new status, or null when nothing moved, as for `archiveDoc`.
 */
export const unarchiveDoc = async (ctx: Ctx, id: string, revision: number | null): Promise<string | null> => {
  let row: Row | null;
  try {
    row = await one(ctx.deps.query,
      `UPDATE documents SET revision = revision + 1,
         status = CASE WHEN finalized_version_id IS NOT NULL THEN 'FINALIZED' ELSE 'DRAFT' END, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND status = 'ARCHIVED' AND ($4::bigint IS NULL OR revision = $4)
       RETURNING status`,
      [id, ctx.user.id, ts(ctx.now), revision]);
  } catch (error) {
    if (isUnique(error)) {
      const current = await one(ctx.deps.query, "SELECT revision FROM documents WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
      throw conflict(current?.revision ?? revision ?? 0);
    }
    throw error;
  }
  if (!row) {return null;}
  await enqueueIngest(ctx, { documentId: id });
  return String(row.status);
};

const restoreDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { expectedRevision: { kind: "int", required: true } });
  const expected = Number(values.expectedRevision);
  const doc = await loadDocument(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  if (doc.status !== "ARCHIVED") {return data(200, documentDto(doc), ctx.rid);}
  const status = (await unarchiveDoc(ctx, id, expected)) ?? await failedUpdate(ctx, "documents", id);
  return data(200, documentDto({ ...doc, revision: expected + 1, status, updated_at: ts(ctx.now) }), ctx.rid);
};

const sharingUnavailable = (): HttpError => new HttpError(404, "SHARING_UNAVAILABLE", "sharing unavailable");

const storedOf = (value: unknown): Stored => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || (typeof value === "object" && value !== null)) {return value;}
  return null;
};

const jsonValue = (value: unknown): Stored => {
  if (typeof value !== "string" || value === "") {return storedOf(value);}
  try { return storedOf(JSON.parse(value)); } catch { return value; }
};

const shareDocument = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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

const revokeShare = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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

const readShare = async (ctx: Ctx, token: string): Promise<Response> => {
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

export const dispatchDocuments = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/documents") {
    if (method === "GET") {return listDocuments(ctx);}
    if (method === "POST") {return createDocument(ctx);}
    return null;
  }
  const versionDiff = path.match(/^\/api\/v1\/documents\/([^/]+)\/versions\/([^/]+)\/diff$/);
  if (versionDiff && method === "GET") {return diffVersions(ctx, versionDiff[1], versionDiff[2]);}
  const versionRestore = path.match(/^\/api\/v1\/documents\/([^/]+)\/versions\/([^/]+)\/restore$/);
  if (versionRestore && method === "POST") {return restoreVersion(ctx, versionRestore[1], versionRestore[2]);}
  const versions = path.match(/^\/api\/v1\/documents\/([^/]+)\/versions(?:\/([^/]+))?$/);
  if (versions) {
    if (!versions[2] && method === "GET") {return listVersions(ctx, versions[1]);}
    if (!versions[2] && method === "POST") {return createVersion(ctx, versions[1]);}
    if (versions[2] && method === "GET") {return getVersion(ctx, versions[1], versions[2]);}
    return null;
  }
  const apply = path.match(/^\/api\/v1\/documents\/([^/]+)\/revisions\/([^/]+)\/apply$/);
  if (apply && method === "POST") {return applyRevision(ctx, apply[1], apply[2]);}
  const result = path.match(/^\/api\/v1\/documents\/([^/]+)\/exports\/([^/]+)\/result$/);
  if (result && method === "POST") {return recordExportResult(ctx, result[1], result[2]);}
  const shared = path.match(/^\/api\/v1\/documents\/shared\/([^/]+)$/);
  if (shared && method === "GET") {return readShare(ctx, shared[1]);}
  const share = path.match(/^\/api\/v1\/documents\/([^/]+)\/share$/);
  if (share && method === "POST") {return shareDocument(ctx, share[1]);}
  if (share && method === "DELETE") {return revokeShare(ctx, share[1]);}
  const baseProfile = path.match(/^\/api\/v1\/documents\/([^/]+)\/base-profile$/);
  if (baseProfile && method === "POST") {return setBaseProfile(ctx, baseProfile[1]);}
  const profile = path.match(/^\/api\/v1\/documents\/([^/]+)\/profile$/);
  if (profile && method === "POST") {return convertProfile(ctx, profile[1]);}
  const m = path.match(/^\/api\/v1\/documents\/([^/]+)(?:\/(edits|review|finalize|archive|restore|exports))?$/);
  if (!m) {return null;}
  const [, id, sub] = m;
  if (!sub && method === "GET") {return getDocument(ctx, id);}
  if (!sub && method === "PATCH") {return patchDocument(ctx, id);}
  if (sub === "edits" && method === "POST") {return applyEdits(ctx, id);}
  if (sub === "review" && method === "POST") {return reviewDocument(ctx, id);}
  if (sub === "finalize" && method === "POST") {return finalizeDocument(ctx, id);}
  if (sub === "archive" && method === "POST") {return archiveDocument(ctx, id);}
  if (sub === "restore" && method === "POST") {return restoreDocument(ctx, id);}
  if (sub === "exports" && method === "GET") {return listExports(ctx, id);}
  if (sub === "exports" && method === "POST") {return createExport(ctx, id);}
  return null;
};
