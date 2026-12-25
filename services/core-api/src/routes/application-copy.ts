/** What an application was sent with, read by the company it went to and by the person who sent it. */
import { isMissingRelation, isUndefinedColumn, one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { objectKeyOf, readFile } from "../files.ts";
import { data, downloadHeaders, jsonList, requireUuid } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { notFound } from "./recruiting-shared.ts";

export const snapshotText = (value: unknown): string => {
  if (value !== null && value !== undefined && typeof value === "object") {return JSON.stringify(value);}
  return String(value ?? "");
};

const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const objectOf = (value: unknown): Row | null => {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  return isRow(raw) ? raw : null;
};

export const textOrNull = (value: unknown): string | null => (value === null || value === undefined) ? null : String(value);

export const tenureOf = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") {return null;}
  const years = Number(value);
  return Number.isInteger(years) ? years : null;
};

/** `kind` is that of the document as it is now, null once it is gone. */
export const snapshotDocuments = async (ctx: Ctx, applicationId: string): Promise<Array<{ id: string; title: string; kind: string | null; content: string }>> => {
  const rows = await query(ctx.deps.query,
    `SELECT s.id, s.title, s.content, (SELECT to_jsonb(d) ->> 'kind' FROM documents d WHERE d.id = s.document_id) AS kind
     FROM application_snapshots s WHERE s.application_id = $1 ORDER BY s.created_at, s.id`,
    [applicationId]);
  return rows.rows.map((row) => ({
    id: String(row.id),
    title: String(row.title ?? ""),
    kind: textOrNull(row.kind),
    content: snapshotText(row.content),
  }));
};

export const applicationFiles = async (ctx: Ctx, applicationId: string): Promise<Array<{ id: string; fileName: string; mimeType: string; size: number; pageCount: number | null }>> => {
  try {
    const rows = await query(ctx.deps.query,
      "SELECT id, file_name, mime_type, size, page_count FROM application_files WHERE application_id = $1 ORDER BY created_at, id",
      [applicationId]);
    return rows.rows.map((row) => ({
      id: String(row.id),
      fileName: String(row.file_name ?? ""),
      mimeType: String(row.mime_type ?? ""),
      size: Number(row.size ?? 0),
      pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
    }));
  } catch (error) {
    if (isMissingRelation(error) || isUndefinedColumn(error)) {return [];}
    throw error;
  }
};

/** The answer for a row of application_files that the caller was found to have a right to. */
export const storedFileResponse = async (ctx: Ctx, row: Row | null): Promise<Response> => {
  if (!row) {throw notFound();}
  const key = objectKeyOf(row.object_key);
  const bytes = key ? await readFile(ctx.env.FILES, key) : null;
  if (!bytes) {throw notFound();}
  return new Response(bytes, {
    status: 200,
    headers: {
      ...downloadHeaders(String(row.file_name ?? "file")),
      "content-length": String(bytes.byteLength),
      "x-request-id": ctx.rid,
    },
  });
};

// The caller's own application only: the same 404 as GET /applications/{id} gives.
const ownSent = async (ctx: Ctx, idRaw: string): Promise<{ id: string; row: Row }> => {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    `SELECT a.applied_at, to_jsonb(a) -> 'applicant_snapshot' AS applicant_snapshot, u.display_name, u.contact_email
     FROM applications a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND a.user_id = $2`,
    [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return { id, row };
};

export const getSent = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const { id, row } = await ownSent(ctx, idRaw);
  const [documents, files] = await Promise.all([snapshotDocuments(ctx, id), applicationFiles(ctx, id)]);
  const snap = objectOf(row.applicant_snapshot);
  return data(200, {
    copy: documents.length || files.length || snap ? "KEPT" : "NONE",
    sentAt: ts(row.applied_at),
    documents,
    files,
    profile: snap ? {
      headline: String(snap.headline ?? ""),
      jobCategory: textOrNull(snap.jobCategory),
      tenureYears: tenureOf(snap.tenureYears),
      careers: jsonList(snap.careers),
      skills: jsonList(snap.skills).map(String),
      capturedAt: ts(snap.capturedAt),
    } : null,
    contact: { displayName: String(row.display_name ?? ""), email: String(row.contact_email ?? "") },
  }, ctx.rid);
};

export const getSentFile = async (ctx: Ctx, idRaw: string, fileRaw: string): Promise<Response> => {
  const { id } = await ownSent(ctx, idRaw);
  const fileId = requireUuid(fileRaw, "fileId");
  return storedFileResponse(ctx, await one(ctx.deps.query,
    "SELECT file_name, mime_type, object_key FROM application_files WHERE id = $1 AND application_id = $2",
    [fileId, id]));
};
