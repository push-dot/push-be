import { strictBody } from "../body.ts";
import { isUnique, one, query } from "../db.ts";
import { blocksOf, hunkEdits, lineDiff, replaced } from "../document-content.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import {
  DOC_COLS, VERSION_COLS, PROPOSAL_COLS, nil, isRow, notFound, conflict, transition, approvalStale, str, blockLines,
  versionDto, loadDocument, loadMutable, loadVersion, saveVersion, blockInputs,
} from "./document-rows.ts";
import type { Row } from "./document-rows.ts";

export const listVersions = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadDocument(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, VERSION_COLS, "document_versions", ["user_id = $1", "document_id = $2"], [ctx.user.id, id], page, versionDto);
};

export const getVersion = async (ctx: Ctx, idRaw: string, versionRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const versionId = requireUuid(versionRaw, "versionId");
  await loadDocument(ctx, id);
  return data(200, versionDto(await loadVersion(ctx, id, versionId)), ctx.rid);
};

export const diffVersions = async (ctx: Ctx, idRaw: string, versionRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const versionId = requireUuid(versionRaw, "versionId");
  const against = requireUuid(ctx.url.searchParams.get("against") ?? "", "against");
  await loadDocument(ctx, id);
  const to = await loadVersion(ctx, id, versionId);
  const from = await loadVersion(ctx, id, against);
  const diff = lineDiff(blockLines(from), blockLines(to));
  return data(200, {
    from: String(from.id), to: String(to.id), fromNumber: Number(from.number), toNumber: Number(to.number),
    unified: diff.unified, added: diff.added, removed: diff.removed,
  }, ctx.rid);
};

export const restoreVersion = async (ctx: Ctx, idRaw: string, versionRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const versionId = requireUuid(versionRaw, "versionId");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
  });
  const expected = Number(values.expectedRevision);
  const doc = await loadMutable(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  const version = await loadVersion(ctx, id, versionId);
  return data(201, await saveVersion(ctx, doc, expected, version.content, blocksOf(version.blocks), "restored from v" + version.number), ctx.rid);
};

export const createVersion = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    content: { kind: "object", required: true },
    blocks: { kind: "any" },
    changeNote: { kind: "str" },
  });
  const blocks = blockInputs(values.blocks);
  const expected = Number(values.expectedRevision);
  const doc = await loadMutable(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  return data(201, await saveVersion(ctx, doc, expected, values.content, blocks, String(values.changeNote ?? "")), ctx.rid);
};

export const applyRevision = async (ctx: Ctx, idRaw: string, proposalRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const proposalId = requireUuid(proposalRaw, "revisionId");
  const { values } = await strictBody(ctx.request, { expectedRevision: { kind: "int", required: true } });
  const expected = Number(values.expectedRevision);
  const doc = await loadMutable(ctx, id);
  if (Number(doc.revision) !== expected) {throw conflict(doc.revision);}
  const proposal = await one(ctx.deps.query, `SELECT ${PROPOSAL_COLS} FROM revision_proposals WHERE id = $1 AND user_id = $2 AND document_id = $3`,
    [proposalId, ctx.user.id, id]);
  if (!proposal) {throw notFound();}
  if (!nil(proposal.applied_at)) {throw transition("proposal already applied");}
  if (nil(doc.latest_version_id) || String(doc.latest_version_id) !== String(proposal.source_version_id) || Number(proposal.source_revision) !== Number(doc.revision)) {
    throw approvalStale("document changed since the proposal was created");
  }
  const src = await loadVersion(ctx, id, String(proposal.source_version_id));
  const selection: Row = isRow(proposal.selection) ? proposal.selection : {};
  const edit = replaced(src.content, blocksOf(src.blocks), [[String(selection.text ?? ""), String(proposal.replacement)]]);
  if (!edit.applied) {throw approvalStale("selection text no longer present in the version");}
  return data(200, await saveVersion(ctx, doc, expected, edit.content, edit.blocks, "applied proposal " + proposalId, { proposalId }), ctx.rid);
};

type EditTarget = { postingId: string; jobId: null } | { postingId: null; jobId: string };

const editTarget = (body: Row): EditTarget | null => {
  const hasPosting = body.postingId !== undefined && body.postingId !== null;
  const hasJob = body.jobId !== undefined && body.jobId !== null;
  if (hasPosting && hasJob) {throw fieldError("postingId", "send postingId or jobId, not both");}
  if (hasPosting) {return { postingId: requireUuid(String(body.postingId), "postingId"), jobId: null };}
  if (hasJob) {return { postingId: null, jobId: requireUuid(String(body.jobId), "jobId") };}
  return null;
};

const requireTarget = async (ctx: Ctx, target: EditTarget): Promise<void> => {
  const found = target.postingId !== null
    ? await one(ctx.deps.query, "SELECT 1 FROM job_postings WHERE id = $1", [target.postingId])
    : await one(ctx.deps.query, "SELECT 1 FROM jobs WHERE id = $1 AND user_id = $2", [target.jobId, ctx.user.id]);
  if (!found) {throw notFound();}
};

const findCopy = async (ctx: Ctx, baseId: string, targetId: string): Promise<Row | null> =>
  one(ctx.deps.query,
    `SELECT ${DOC_COLS} FROM documents WHERE user_id = $1 AND base_document_id = $2 AND COALESCE(posting_id, job_id) = $3 AND status <> 'ARCHIVED'`,
    [ctx.user.id, baseId, targetId]);

/** Chat edits (the harness `edit_document` tool): `DocumentService.apply_hunks`. */
export const applyEdits = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  let parsed: unknown;
  try { parsed = JSON.parse(await ctx.request.text()); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid request body"); }
  if (!isRow(parsed)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  const body = parsed;
  const edits = hunkEdits(Array.isArray(body.hunks) ? body.hunks : []);
  const target = editTarget(body);
  const targetId = target === null ? null : target.postingId ?? target.jobId;
  const doc = await loadMutable(ctx, id);
  if (target !== null) {await requireTarget(ctx, target);}
  let editDoc = doc;
  let forkBase: Row | null = null;
  if (target !== null && targetId !== null) {
    const baseId = str(doc.base_document_id);
    if (baseId !== null) {
      const same = target.postingId !== null ? str(doc.posting_id) === target.postingId : str(doc.job_id) === target.jobId;
      if (!same) {throw fieldError("postingId", "this document is a copy for another posting");}
    } else {
      const copy = await findCopy(ctx, id, targetId);
      if (copy) {editDoc = copy;}
      else {forkBase = doc;}
    }
  }
  const expectedVersion = body.revisionId ? String(body.revisionId) : "";
  if (nil(editDoc.latest_version_id) || (expectedVersion && expectedVersion !== String(editDoc.latest_version_id))) {throw conflict(editDoc.revision);}
  const src = await loadVersion(ctx, String(editDoc.id), String(editDoc.latest_version_id));
  const edit = replaced(src.content, blocksOf(src.blocks), edits);
  if (!edit.applied) {throw conflict(editDoc.revision);}
  if (forkBase === null) {
    return data(200, await saveVersion(ctx, editDoc, Number(editDoc.revision), edit.content, edit.blocks, "applied chat edit"), ctx.rid);
  }
  const now = ts(ctx.now);
  const copyRow: Row = {
    id: crypto.randomUUID(), user_id: ctx.user.id, revision: 1, application_id: forkBase.application_id ?? null,
    title: forkBase.title, kind: forkBase.kind, template: forkBase.template, language: forkBase.language,
    status: "DRAFT", latest_version_id: null, finalized_version_id: null, created_at: now, updated_at: now,
    base_document_id: String(forkBase.id), posting_id: target?.postingId ?? null, job_id: target?.jobId ?? null,
  };
  try {
    await query(ctx.deps.query,
      `INSERT INTO documents (${DOC_COLS}) VALUES ($1,$2,1,$3,$4,$5,$6,$7,'DRAFT',NULL,NULL,$8,$8,$9,$10,$11)`,
      [copyRow.id, ctx.user.id, copyRow.application_id, copyRow.title, copyRow.kind, copyRow.template, copyRow.language, now,
        copyRow.base_document_id, copyRow.posting_id, copyRow.job_id]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    const found = await findCopy(ctx, String(forkBase.id), String(targetId));
    if (!found) {throw conflict(doc.revision);}
    return data(200, await saveVersion(ctx, found, Number(found.revision), edit.content, edit.blocks, "posting copy"), ctx.rid);
  }
  return data(200, await saveVersion(ctx, copyRow, 1, edit.content, edit.blocks, "posting copy"), ctx.rid);
};
