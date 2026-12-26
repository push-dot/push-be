import { strictBody, strictObject } from "../body.ts";
import { one, query } from "../db.ts";
import { blocksOf } from "../document-content.ts";
import { HttpError, data, fieldError, hashJson, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import {
  EXPORT_COLS, nil, notFound, transition, exportResultOf, exportDto, loadDocument, loadMutable, loadVersion,
} from "./document-rows.ts";

export const createExport = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    versionId: { kind: "uuid", required: true },
    format: { kind: "str", required: true },
    rendererVersion: { kind: "str", required: true },
  });
  const format = String(values.format);
  if (format !== "PDF" && format !== "DOCX") {throw fieldError("format", "must be PDF or DOCX");}
  if (!values.rendererVersion) {throw fieldError("rendererVersion", "required");}
  const doc = await loadMutable(ctx, id);
  const version = await loadVersion(ctx, id, String(values.versionId));
  const hubLatest = String(doc.kind) === "HUB_PROFILE"
    && !nil(doc.latest_version_id)
    && String(doc.latest_version_id) === String(version.id);
  if (!hubLatest && (nil(doc.finalized_version_id) || String(doc.finalized_version_id) !== String(version.id))) {
    throw new HttpError(422, "DOCUMENT_NOT_FINALIZED", "only the finalized version can be exported");
  }
  const now = ts(ctx.now);
  const blocks = blocksOf(version.blocks);
  const row = {
    id: ctx.rowId ?? crypto.randomUUID(), document_id: id, version_id: version.id, format, template: doc.template, language: doc.language ?? "",
    content: version.content, blocks, content_hash: await hashJson(version.content), status: "READY_TO_RENDER",
    renderer_version: values.rendererVersion, result: null, created_at: now, updated_at: now,
  };
  await query(ctx.deps.query,
    `INSERT INTO document_exports (${EXPORT_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,'READY_TO_RENDER',$11,NULL,$12,$12)`,
    [row.id, ctx.user.id, id, version.id, format, row.template, row.language, JSON.stringify(version.content), JSON.stringify(blocks),
      row.content_hash, row.renderer_version, now]);
  return data(201, exportDto(row), ctx.rid);
};

export const listExports = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadDocument(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, EXPORT_COLS, "document_exports", ["user_id = $1", "document_id = $2"], [ctx.user.id, id], page, exportDto);
};

export const recordExportResult = async (ctx: Ctx, idRaw: string, exportRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const exportId = requireUuid(exportRaw, "exportId");
  const { values } = await strictBody(ctx.request, {
    sha256: { kind: "str", required: true },
    byteLength: { kind: "int", required: true },
    pageCount: { kind: "int", nullable: true },
    validation: { kind: "any" },
    status: { kind: "str", required: true },
    errorCode: { kind: "str", nullable: true },
  });
  const validation = values.validation === undefined ? {} : strictObject(values.validation, {
    koreanText: { kind: "bool" }, links: { kind: "bool" }, atsText: { kind: "bool" },
  }).values;
  const status = String(values.status);
  if (status !== "SUCCEEDED" && status !== "FAILED") {throw fieldError("status", "must be SUCCEEDED or FAILED");}
  if (!values.sha256 || Number(values.byteLength) < 0) {throw fieldError("sha256", "sha256 and non-negative byteLength are required");}
  const row = await one(ctx.deps.query, `SELECT ${EXPORT_COLS} FROM document_exports WHERE id = $1 AND user_id = $2 AND document_id = $3`,
    [exportId, ctx.user.id, id]);
  if (!row) {throw notFound();}
  if (row.status !== "READY_TO_RENDER") {throw transition("export result already recorded");}
  const result = exportResultOf({
    sha256: values.sha256, byteLength: values.byteLength, pageCount: values.pageCount ?? null,
    validation: { koreanText: validation.koreanText === true, links: validation.links === true, atsText: validation.atsText === true },
    errorCode: values.errorCode ?? null,
    reportedBy: "CLIENT",
  });
  const now = ts(ctx.now);
  const recorded = await one(ctx.deps.query,
    "UPDATE document_exports SET status = $2, result = $3::jsonb, updated_at = $4 WHERE id = $1 AND user_id = $5 AND status = 'READY_TO_RENDER' RETURNING id",
    [exportId, status, JSON.stringify(result), now, ctx.user.id]);
  if (!recorded) {throw transition("export result already recorded");}
  return data(200, exportDto({ ...row, status, result, updated_at: now }), ctx.rid);
};
