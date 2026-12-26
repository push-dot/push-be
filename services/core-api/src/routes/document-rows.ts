import { strictObject } from "../body.ts";
import type { DbValue, QueryResult } from "../db.ts";
import { one, query } from "../db.ts";
import { blocksOf, codePointSlice, computeQuality, qualityOf, validateDocumentContent } from "../document-content.ts";
import type { Block, Quality } from "../document-content.ts";
import { HttpError, fieldError } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { enqueueIngestAfterSave } from "../jobs/ingest.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";

export const DOC_COLS = "id, user_id, revision, application_id, title, kind, template, language, status, latest_version_id, finalized_version_id, created_at, updated_at, base_document_id, posting_id, job_id";
export const VERSION_COLS = "id, user_id, document_id, application_id, number, content, blocks, change_note, quality, created_at";
export const PROPOSAL_COLS = "id, user_id, document_id, source_version_id, source_revision, selection, replacement, evidence_refs, claim_status, applied_at, created_at";
export const EXPORT_COLS = "id, user_id, document_id, version_id, format, template, language, content, blocks, content_hash, status, renderer_version, result, created_at, updated_at";
export type Row = QueryResult["rows"][number];
export const nil = (value: unknown): value is null | undefined => value === null || value === undefined;
export const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
export const conflict = (current: unknown): HttpError => new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current) });
export const transition = (message: string): HttpError => new HttpError(409, "INVALID_TRANSITION", message);
export const approvalRequired = (message: string): HttpError => new HttpError(409, "APPROVAL_REQUIRED", message);
export const approvalStale = (message: string): HttpError => new HttpError(409, "APPROVAL_STALE", message);
export const str = (value: unknown): string | null => (nil(value) ? null : String(value));

export const documentDto = (row: Row) => ({
  id: String(row.id),
  revision: Number(row.revision),
  applicationId: str(row.application_id),
  title: String(row.title),
  kind: String(row.kind),
  template: String(row.template),
  language: String(row.language ?? ""),
  status: String(row.status),
  latestVersionId: str(row.latest_version_id),
  finalizedVersionId: str(row.finalized_version_id),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
  baseDocumentId: str(row.base_document_id),
  postingId: str(row.posting_id),
  jobId: str(row.job_id),
});

/** Archived list rows only. purgeAt is updated_at plus the 30-day retention window. */
export const archivedDocumentDto = (row: Row) => ({
  ...documentDto(row),
  archivedAt: ts(row.updated_at),
  purgeAt: ts(row.purge_at),
});

/** A version as saveVersion builds it: content, blocks and quality are typed values, not yet a stored row. */
interface FreshVersion {
  id: string; document_id: string; application_id: DbValue; number: number;
  content: unknown; blocks: Array<Block>; change_note: string; quality: Quality; created_at: string | null;
}

export const blockLines = (row: Row): Array<string> => blocksOf(row.blocks).map((b) => String(b.text ?? ""));

export const versionDto = (row: Row | FreshVersion) => ({
  id: String(row.id),
  documentId: String(row.document_id),
  applicationId: str(row.application_id),
  number: Number(row.number),
  content: row.content,
  blocks: blocksOf(row.blocks),
  changeNote: String(row.change_note ?? ""),
  quality: qualityOf(row.quality),
  createdAt: ts(row.created_at),
});

export const exportResultOf = (value: unknown): JsonObject | null => {
  if (!isRow(value)) {return null;}
  const r = value;
  const v: Row = isRow(r.validation) ? r.validation : {};
  const pageCount = r.pageCount ?? r.page_count;
  const errorCode = r.errorCode ?? r.error_code;
  const result: JsonObject = {
    sha256: String(r.sha256),
    byteLength: Number(r.byteLength ?? r.byte_length),
  };
  if (!nil(pageCount)) {result.pageCount = Number(pageCount);}
  result.validation = { koreanText: Boolean(v.koreanText ?? v.korean_text), links: Boolean(v.links), atsText: Boolean(v.atsText ?? v.ats_text) };
  if (!nil(errorCode)) {result.errorCode = String(errorCode);}
  if (!nil(r.reportedBy)) {result.reportedBy = String(r.reportedBy);}
  return result;
};

export const exportDto = (row: Row) => ({
  id: String(row.id),
  documentId: String(row.document_id),
  versionId: String(row.version_id),
  format: String(row.format),
  template: String(row.template),
  language: String(row.language ?? ""),
  content: row.content,
  blocks: blocksOf(row.blocks),
  contentHash: String(row.content_hash),
  status: String(row.status),
  rendererVersion: String(row.renderer_version),
  result: exportResultOf(row.result),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});


export const loadDocument = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${DOC_COLS} FROM documents WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

/** Archived documents take no new work: writes, shares, exports, AI jobs, submission drafts, chat context. */
export const rejectArchived = (row: Row | null | undefined): void => {
  if (row?.status === "ARCHIVED") {throw transition("document is archived");}
};

/** `_get_mutable`: archived documents take no writes. */
export const loadMutable = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await loadDocument(ctx, id);
  rejectArchived(row);
  return row;
};

export const loadVersion = async (ctx: Ctx, docId: string, versionId: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${VERSION_COLS} FROM document_versions WHERE id = $1 AND user_id = $2 AND document_id = $3`,
    [versionId, ctx.user.id, docId]);
  if (!row) {throw notFound();}
  return row;
};

export const failedUpdate = async (ctx: Ctx, table: string, id: string): Promise<never> => {
  const current = await one(ctx.deps.query, `SELECT revision FROM ${table} WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!current) {throw notFound();}
  throw conflict(current.revision);
};

/** `_verify_blocks`: sets each block's claim status; returns evidence ids in first-seen order. */
export const verifyBlocks = async (ctx: Ctx, blocks: Array<Block>): Promise<Array<string>> => {
  const wanted = [...new Set(blocks.flatMap((b) => b.evidenceRefs.map((ref) => ref.evidenceId)))];
  const rows = wanted.length
    ? (await query(ctx.deps.query,
      "SELECT id, source_text, archived FROM career_evidence WHERE user_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)",
      [ctx.user.id, JSON.stringify(wanted)])).rows
    : [];
  const evidence = new Map(rows.map((row) => [String(row.id), row]));
  const seen = new Set<string>();
  for (const b of blocks) {
    if (!b.evidenceRefs.length) {
      b.claimStatus = "UNSUPPORTED";
      continue;
    }
    let status = "SUPPORTED";
    for (const ref of b.evidenceRefs) {
      const e = evidence.get(ref.evidenceId);
      if (!e) {throw fieldError("blocks", "evidence " + ref.evidenceId + " not found");}
      seen.add(ref.evidenceId);
      if (e.archived) {throw fieldError("blocks", "evidence " + ref.evidenceId + " is archived");}
      const span = codePointSlice(String(e.source_text), ref.start, ref.end);
      if (span === null) {throw fieldError("blocks", "evidenceRef range out of bounds for " + ref.evidenceId);}
      if (!span || !b.text.includes(span)) {status = "NEEDS_REVIEW";}
    }
    b.claimStatus = status;
  }
  return [...seen];
};

/**
 * `_save_edit` / `create_version`: validate, verify, then write the version and move the
 * document to it in one statement, guarded by the document revision.
 */
export const saveVersion = async (
  ctx: Ctx, doc: Row, expected: number, content: unknown, blocks: Array<Block>, note: string,
  extra?: { proposalId: string },
): Promise<{ document: ReturnType<typeof documentDto>; version: ReturnType<typeof versionDto> }> => {
  validateDocumentContent(content, blocks);
  await verifyBlocks(ctx, blocks);
  const quality = computeQuality(blocks);
  const now = ts(ctx.now);
  const versionId = crypto.randomUUID();
  const docId = String(doc.id);
  const saved = await one(ctx.deps.query,
    `WITH upd AS (UPDATE documents SET revision = revision + 1, latest_version_id = $3, finalized_version_id = NULL,
         status = CASE WHEN status = 'FINALIZED' THEN 'DRAFT' ELSE status END, updated_at = $4
       WHERE id = $1 AND user_id = $2 AND revision = $5 RETURNING id),
     ins AS (INSERT INTO document_versions (${VERSION_COLS})
       SELECT $3, $2, $1, $6, (SELECT COALESCE(MAX(number), 0) + 1 FROM document_versions WHERE document_id = $1), $7::jsonb, $8::jsonb, $9, $10::jsonb, $4
       FROM upd RETURNING number),
     used AS (UPDATE revision_proposals SET applied_at = $4 FROM upd WHERE revision_proposals.id = $11 AND revision_proposals.user_id = $2 AND $11::uuid IS NOT NULL)
     SELECT number FROM ins`,
    [docId, ctx.user.id, versionId, now, expected, doc.application_id ?? null, JSON.stringify(content), JSON.stringify(blocks),
      note, JSON.stringify(quality), extra?.proposalId ?? null]);
  if (!saved) {await failedUpdate(ctx, "documents", docId);}
  await enqueueIngestAfterSave(ctx, { documentId: docId });
  const document = {
    ...doc, revision: expected + 1, latest_version_id: versionId, finalized_version_id: null,
    status: doc.status === "FINALIZED" ? "DRAFT" : doc.status, updated_at: now,
  };
  const version = {
    id: versionId, document_id: docId, application_id: doc.application_id ?? null, number: Number(saved?.number),
    content, blocks, change_note: note, quality, created_at: now,
  };
  return { document: documentDto(document), version: versionDto(version) };
};

export const blockInputs = (value: unknown): Array<Block> => {
  if (value === undefined) {return [];}
  if (!Array.isArray(value)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  return value.map((raw) => {
    const b = strictObject(raw, { id: { kind: "str", required: true }, text: { kind: "str", required: true }, evidenceRefs: { kind: "any" } }).values;
    const refs = b.evidenceRefs === undefined ? [] : b.evidenceRefs;
    if (!Array.isArray(refs)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
    return {
      id: String(b.id),
      text: String(b.text),
      evidenceRefs: refs.map((r) => {
        const ref = strictObject(r, { evidenceId: { kind: "uuid", required: true }, start: { kind: "int", required: true }, end: { kind: "int", required: true } }).values;
        return { evidenceId: String(ref.evidenceId), start: Number(ref.start), end: Number(ref.end) };
      }),
      claimStatus: "",
    };
  });
};
