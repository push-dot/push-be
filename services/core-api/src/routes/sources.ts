import { isUndefinedColumn, one, query } from "../db.ts";
import { objectKeyOf, readFile, sourceKey } from "../files.ts";
import { HttpError, data, fieldError, noContent, pageBody, requireUuid } from "../http.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "../jobs/enqueue.ts";
import { pageOf, ts } from "../page.ts";
import { encodeCursor, parseUtc } from "../time.ts";
import type { Ctx } from "../types.ts";
import { fileNameHeader, isMultipart, mimeBody, rawMimeType, readCapped, tooLarge } from "../upload-body.ts";
import { assertUploadQuota, declaredTooLarge } from "./images.ts";
import { readObject, textOf } from "./recruiting-shared.ts";

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const MAX_SOURCE_BYTES = 20 << 20;
export const SOURCE_UPLOAD_BODY_CAP = MAX_SOURCE_BYTES + (64 << 10);
export const SOURCE_QUOTA = { files: 100, bytes: 300 << 20 };
const SOURCE_USAGE = "SELECT count(*)::int AS files, COALESCE(sum(size), 0)::bigint AS bytes FROM sources WHERE user_id = $1";

const ALLOWED_SOURCE_MIME = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "application/octet-stream",
]);

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

const base64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x80_00) {bin += String.fromCharCode(...bytes.subarray(i, i + 0x80_00));}
  return btoa(bin);
};

type SourceUpload = { kind: string; fileName: string; mime: string; bytes: Uint8Array<ArrayBuffer> };

const readMultipart = async (request: Request): Promise<SourceUpload> => {
  if (declaredTooLarge(request, MAX_SOURCE_BYTES)) {throw tooLarge();}
  const form = await request.formData();
  const kind = form.get("kind");
  if (!kind || typeof kind !== "string") {throw fieldError("kind", "required");}
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required");}
  if (file.size > MAX_SOURCE_BYTES) {throw tooLarge();}
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_SOURCE_BYTES) {throw tooLarge();}
  return { kind, fileName: file.name, mime: mimeBody(file.type), bytes };
};

const readRaw = async (request: Request): Promise<SourceUpload> => {
  const kind = new URL(request.url).searchParams.get("kind");
  if (!kind) {throw fieldError("kind", "required");}
  const fileName = fileNameHeader(request);
  return { kind, fileName, mime: rawMimeType(request), bytes: await readCapped(request, MAX_SOURCE_BYTES) };
};

export const createSource = async (ctx: Ctx): Promise<Response> => {
  const { kind, fileName, mime, bytes } = await (isMultipart(ctx.request) ? readMultipart(ctx.request) : readRaw(ctx.request));
  if (!ALLOWED_SOURCE_MIME.has(mime)) {throw fieldError("file", "unsupported file type " + mime);}
  await assertUploadQuota(ctx, SOURCE_USAGE, SOURCE_QUOTA, bytes.length);
  const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
  const id = crypto.randomUUID();
  const docKind = kind.trim().slice(0, 40) || null;
  // With the FILES bucket bound the bytes go to R2 and the row keeps only the key.
  const bucket = ctx.env.FILES;
  const objectKey = bucket ? sourceKey(ctx.user.id, id) : null;
  if (bucket && objectKey) {await bucket.put(objectKey, bytes, { httpMetadata: { contentType: mime } });}
  const stored = [id, ctx.user.id, fileName, mime, bytes.length, sha, `db://sources/${id}`, "STORED", ctx.now.toISOString(), objectKey ? null : base64(bytes)];
  try {
    try {
      await query(ctx.deps.query,
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, content, doc_kind, object_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,decode($10,'base64'),$11,$12)",
        [...stored, docKind, objectKey]);
    } catch (error) {
      if (!isUndefinedColumn(error)) {throw error;}
      await query(ctx.deps.query,
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, content, object_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,decode($10,'base64'),$11)",
        [...stored, objectKey]);
    }
  } catch (error) {
    if (bucket && objectKey) {await bucket.delete(objectKey).catch(() => undefined);}
    throw error;
  }
  const { jobId } = await enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type: "ingest",
    userId: ctx.user.id,
    plan: "FREE",
    payload: { sourceId: id },
  });
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher("q:ingest"));
  return data(201, {
    id, fileName, mimeType: mime, size: bytes.length, sha256: sha, status: "STORED",
    textQuality: "UNKNOWN", jobId,
  }, ctx.rid);
};

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

type LibraryItem = { id: string; fileName: string; mimeType: string; size: number; pageCount: number | null; textQuality: string; createdAt: string | null; origin: string; kind: string | null; company: string | null; postingTitle: string | null };

const kindOf = (value: unknown): string | null => (value === null || value === undefined) || value === "" ? null : String(value);

export const sourceItem = (row: Row): LibraryItem => ({
  id: String(row.id), fileName: String(row.file_name), mimeType: String(row.mime_type), size: Number(row.size),
  pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
  textQuality: row.text_quality === null || row.text_quality === undefined ? "UNKNOWN" : String(row.text_quality),
  createdAt: ts(row.created_at),
  origin: row.origin ? String(row.origin) : "UPLOAD", kind: kindOf(row.doc_kind), company: null, postingTitle: null,
});

export const documentLibraryItem = (row: Row): LibraryItem => ({
  id: String(row.id), fileName: String(row.title), mimeType: "application/json", size: 0, pageCount: null,
  textQuality: "READABLE", createdAt: ts(row.created_at), origin: "AI", kind: kindOf(row.kind),
  company: row.company === null || row.company === undefined ? null : String(row.company), postingTitle: row.posting_title === null || row.posting_title === undefined ? null : String(row.posting_title),
});

export type DocumentsLibraryRow = LibraryItem;

export const libraryItemsNewerFirst = (a: LibraryItem, b: LibraryItem): number => {
  const byTime = rank(b.createdAt).localeCompare(rank(a.createdAt));
  return byTime || b.id.localeCompare(a.id);
};

const rank = (createdAt: unknown): string => {
  const p = parseUtc(createdAt);
  return `${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}:${p.s}.${String(p.micros).padStart(6, "0")}`;
};

const newerFirst = libraryItemsNewerFirst;

export const listSources = async (ctx: Ctx): Promise<Response> => {
  const kind = ctx.url.searchParams.get("kind") || null;
  if (kind !== null && kind !== "UPLOAD" && kind !== "AI") {throw fieldError("kind", "unsupported kind");}
  const page = pageOf(ctx.url);
  // Each side needs at most limit + 1 rows past the cursor; the merged page is cut from their union.
  const params: Array<unknown> = [ctx.user.id];
  if (page.cursor) {params.push(page.cursor.createdAt, page.cursor.id);}
  params.push(page.limit + 1);
  const tail = (a: string): string => `${page.cursor ? ` AND (${a}created_at, ${a}id) < ($2, $3)` : ""} ORDER BY ${a}created_at DESC, ${a}id DESC LIMIT $${params.length}`;
  const [uploads, documents] = await Promise.all([
    kind === "AI" ? null : query(ctx.deps.query,
      "SELECT id, file_name, mime_type, size, page_count, origin, created_at, to_jsonb(sources)->>'doc_kind' AS doc_kind, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality FROM sources WHERE user_id = $1" + tail(""), params),
    kind === "UPLOAD" ? null : query(ctx.deps.query,
      "SELECT d.id, d.title, d.created_at, to_jsonb(d)->>'kind' AS kind, a.company, a.title AS posting_title FROM documents d LEFT JOIN applications a ON a.id = d.application_id WHERE d.user_id = $1 AND d.status <> 'ARCHIVED'" + tail("d."), params),
  ]);
  const sourceRows = (uploads?.rows ?? []).filter((row) => {
    const name = String(row.file_name ?? "");
    const mime = String(row.mime_type ?? "");
    return !name.toLowerCase().endsWith(".md") && mime.toLowerCase() !== "text/markdown";
  });
  const items: Array<LibraryItem> = [
    ...sourceRows.map(sourceItem),
    ...(documents?.rows ?? []).map(documentLibraryItem),
  ].sort(newerFirst);
  const hasMore = items.length > page.limit;
  const slice = items.slice(0, page.limit);
  const last = slice.at(-1);
  return pageBody(slice, hasMore && last ? encodeCursor(last.createdAt, last.id) : null, hasMore, ctx.rid);
};

const loadSource = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query,
    "SELECT id, file_name, mime_type, size, sha256, status, created_at, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality FROM sources WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

export const getSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const row = await loadSource(ctx, requireUuid(idRaw, "id"));
  return data(200, {
    id: String(row.id), fileName: String(row.file_name), mimeType: String(row.mime_type), size: Number(row.size),
    sha256: String(row.sha256), status: String(row.status),
    textQuality: String(row.text_quality ?? "UNKNOWN"), createdAt: ts(row.created_at),
  }, ctx.rid);
};

export const renameSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  const fileName = textOf(typeof body.fileName === "string" ? body.fileName.trim() : body.fileName, "fileName", 1, 200);
  const row = await one(ctx.deps.query,
    "UPDATE sources SET file_name = $3 WHERE id = $1::uuid AND user_id = $2 RETURNING id, file_name, mime_type, size, page_count, origin, created_at, to_jsonb(sources)->>'doc_kind' AS doc_kind, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality",
    [id, ctx.user.id, fileName]);
  if (!row) {throw notFound();}
  return data(200, sourceItem(row), ctx.rid);
};

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

export const getSourceContent = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    "SELECT mime_type, object_key, encode(COALESCE(content, ''::bytea), 'base64') AS content FROM sources WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
  if (!row) {throw notFound();}
  const mime = String(row.mime_type);
  const key = objectKeyOf(row.object_key);
  const body = key ? await readFile(ctx.env.FILES, key) : fromBase64(String(row.content || "").replaceAll(/\s+/g, ""));
  if (!body) {throw notFound();}
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": mime.startsWith("text/") ? mime + "; charset=utf-8" : mime,
      "x-content-type-options": "nosniff",
      "x-request-id": ctx.rid,
    },
  });
};

/**
 * Career evidence that cites a source keeps the source. The CTE `used` counts that evidence of the
 * caller $1 for the source $2, and a statement that removes the source does so only when `used.n = 0`.
 */
export const CITING_EVIDENCE = "used AS (SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1 AND provenance->>'sourceId' = $2::uuid::text)";

export const refuseCited = (used: unknown): void => {
  if (Number(used) > 0) {
    throw new HttpError(409, "INVALID_TRANSITION", "source is referenced by evidence", {
      reason: "REFERENCED_BY_EVIDENCE",
      evidenceCount: Number(used),
    });
  }
};

/**
 * One round trip: find, check evidence references, delete. Migration 0028 made
 * profiles.resume_source_id ON DELETE SET NULL (0018 had it cascade and deleted the whole profile);
 * the pointer is still cleared in the same statement so the profile never points at a gone source.
 */
const DELETE_SOURCE = `WITH src AS (SELECT id FROM sources WHERE id = $2::uuid AND user_id = $1),
  ${CITING_EVIDENCE},
  unpinned AS (UPDATE profiles SET resume_source_id = NULL FROM src, used
    WHERE profiles.user_id = $1 AND profiles.resume_source_id = src.id AND used.n = 0),
  gone AS (DELETE FROM sources USING used WHERE sources.id = $2::uuid AND sources.user_id = $1 AND used.n = 0 RETURNING sources.id)
  SELECT (SELECT count(*) FROM src)::int AS found, (SELECT n FROM used) AS used, (SELECT count(*) FROM gone)::int AS deleted`;

export const deleteSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query, DELETE_SOURCE, [ctx.user.id, id]);
  if (!Number(row?.found)) {throw notFound();}
  refuseCited(row?.used);
  if (!Number(row?.deleted)) {throw notFound();}
  return noContent(ctx.rid);
};

export const dispatchSources = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/sources") {
    if (method === "GET") {return listSources(ctx);}
    if (method === "POST") {return createSource(ctx);}
    return null;
  }
  const m = path.match(/^\/api\/v1\/sources\/([^/]+)(\/content)?$/);
  if (!m) {return null;}
  if (m[2] && method === "GET") {return getSourceContent(ctx, m[1]);}
  if (!m[2] && method === "GET") {return getSource(ctx, m[1]);}
  if (!m[2] && method === "PATCH") {return renameSource(ctx, m[1]);}
  if (!m[2] && method === "DELETE") {return deleteSource(ctx, m[1]);}
  return null;
};
