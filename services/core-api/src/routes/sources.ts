import { SENSITIVE_KINDS, maskSensitive, maskSensitiveNumbers } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { joinKinds, removalReason } from "../../../../packages/contracts/src/sensitive-kinds.ts";
import type { SensitiveKind } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { isUndefinedColumn, one, query } from "../db.ts";
import { objectKeyOf, readFile, requireFilesBucket } from "../files.ts";
import { HttpError, codePoints, data, downloadHeaders, fieldError, noContent, pageBody, requireUuid } from "../http.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import type { Query, QueryResult } from "../db.ts";
import { pageOf, ts } from "../page.ts";
import { encodeCursor, parseUtc } from "../time.ts";
import type { Ctx } from "../types.ts";
import { checkUploadedDocument, checkWholeDocument } from "../pdf-check.ts";
import type { PdfCheck } from "../pdf-check.ts";
import { langOf } from "../reply-lang.ts";
import { checkedFileName, fileNameHeader, isMultipart, mimeBody, rawMimeType, readCapped, tooLarge } from "../upload-body.ts";
import { DEVICE_TEXT_MAX_CHARS, DOCUMENT_MAX_BYTES, FORM_OVERHEAD_BYTES, assertStorageRoom, claimsPdfOrWord, declaredTooLarge, documentKind, fileNotChecked, isPdf, isReadableText, maskedTextName, normalizeText, sniffDocument, unreadable } from "../upload-rules.ts";
import { readForm, readObject, textOf } from "./recruiting-shared.ts";
import { ignored } from "../ignored.ts";

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

export const SOURCE_UPLOAD_BODY_CAP = DOCUMENT_MAX_BYTES + FORM_OVERHEAD_BYTES;

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

type SourceUpload = { kind: string; fileName: string; mime: string; bytes: Uint8Array<ArrayBuffer> };
/** A scan the phone read before the upload. No bytes: the file stayed on the phone because its text holds a number. */
type DeviceUpload = { kind: string; fileName: string; bytes: Uint8Array<ArrayBuffer> | null; text: string; pageCount: number; phoneKinds: Array<SensitiveKind> };

const DEVICE_MAX_PAGES = 20;

const readDevice = async (form: FormData, kind: string): Promise<DeviceUpload> => {
  if (form.get("textSource") !== "DEVICE") {throw fieldError("textSource", "must be DEVICE");}
  const field = (name: string): string => {
    const value = form.get(name);
    if (typeof value !== "string" || value === "") {throw fieldError(name, "required");}
    return value;
  };
  const fileName = checkedFileName(field("fileName"), "fileName");
  const text = field("text").replaceAll("\r\n", "\n").replaceAll("\0", "");
  if (codePoints(text) > DEVICE_TEXT_MAX_CHARS) {throw fieldError("text", `must be at most ${DEVICE_TEXT_MAX_CHARS} characters`);}
  const pageCount = Number(field("pageCount"));
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > DEVICE_MAX_PAGES) {throw fieldError("pageCount", `must be 1-${DEVICE_MAX_PAGES}`);}
  const found = field("residentNumberFound");
  if (found !== "true" && found !== "false") {throw fieldError("residentNumberFound", "must be true or false");}
  const listed = form.getAll("maskedKinds").map(String);
  if (listed.some((name) => !(SENSITIVE_KINDS as ReadonlyArray<string>).includes(name))) {throw fieldError("maskedKinds", "unknown kind");}
  if (listed.length && found === "false") {throw fieldError("maskedKinds", "needs residentNumberFound true");}
  // A phone that sends no list found a registration number.
  const phoneKinds: Array<SensitiveKind> = found === "false" ? [] : (listed.length ? joinKinds(listed) : ["RESIDENT_NUMBER"]);
  if (found === "true") {return { kind, fileName, bytes: null, text, pageCount, phoneKinds };}
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required without a number in the text");}
  if (file.size > DOCUMENT_MAX_BYTES) {throw tooLarge();}
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(bytes)) {throw fieldError("file", "must be a PDF");}
  return { kind, fileName, bytes, text, pageCount, phoneKinds };
};

const readMultipart = async (request: Request): Promise<SourceUpload | DeviceUpload> => {
  if (declaredTooLarge(request, DOCUMENT_MAX_BYTES)) {throw tooLarge();}
  const form = await readForm(request);
  const kind = form.get("kind");
  if (!kind || typeof kind !== "string") {throw fieldError("kind", "required");}
  if (form.has("textSource")) {return readDevice(form, kind);}
  const file = form.get("file");
  if (!(file instanceof File)) {throw fieldError("file", "required");}
  if (file.size > DOCUMENT_MAX_BYTES) {throw tooLarge();}
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > DOCUMENT_MAX_BYTES) {throw tooLarge();}
  return { kind, fileName: file.name, mime: mimeBody(file.type), bytes };
};

const readRaw = async (request: Request): Promise<SourceUpload> => {
  const kind = new URL(request.url).searchParams.get("kind");
  if (!kind) {throw fieldError("kind", "required");}
  const fileName = fileNameHeader(request);
  return { kind, fileName, mime: rawMimeType(request), bytes: await readCapped(request, DOCUMENT_MAX_BYTES) };
};

/** The stored text file itself holds no sensitive number. */
const maskedText = (bytes: Uint8Array<ArrayBuffer> | null): { bytes: Uint8Array<ArrayBuffer>; kinds: Array<SensitiveKind> } | null => {
  if (bytes === null) {return null;}
  const text = new TextDecoder().decode(bytes);
  const masked = maskSensitive(text);
  return { bytes: masked.text === text ? bytes : new TextEncoder().encode(masked.text), kinds: masked.kinds };
};

/** What a source row holds. text and pageCount: of a scan the phone read. */
type NewSource = { fileName: string; mime: string; payload: Uint8Array<ArrayBuffer>; quality: string; text: string | null; pageCount: number | null; removed: string | null; kinds: Array<SensitiveKind> };

/** What is kept of a file with a sensitive number or a file inside: its masked text alone. */
const asMaskedText = (fileName: string, text: string, kinds: Array<SensitiveKind>): NewSource => ({
  fileName: maskedTextName(fileName), mime: "text/plain", payload: new TextEncoder().encode(text),
  quality: "READABLE", text: null, pageCount: null, removed: removalReason(kinds), kinds,
});

const fromFile = async (ctx: Ctx, upload: SourceUpload): Promise<NewSource> => {
  const mime = sniffDocument(upload.bytes, upload.mime);
  if (mime === null) {throw fieldError("file", "unsupported file type " + upload.mime);}
  const read = mime === "text/plain" || mime === "text/markdown" ? maskedText(normalizeText(upload.bytes)) : { bytes: upload.bytes, kinds: [] };
  if (read === null) {throw fieldError("file", "unsupported file type " + upload.mime);}
  if (mime.startsWith("text/") && claimsPdfOrWord(upload.fileName, upload.mime)) {throw unreadable("file");}
  const fileName = maskSensitiveNumbers(upload.fileName);
  const payload = read.bytes;
  const stored = { fileName, mime, payload, text: null, pageCount: null, removed: null, kinds: read.kinds };
  const kind = documentKind(mime);
  if (!kind) {return { ...stored, quality: isReadableText(new TextDecoder().decode(payload)) ? "READABLE" : "UNREADABLE" };}
  const found = await checkUploadedDocument(ctx, kind, payload);
  return found.text !== null && (found.residentNumber || found.holdsFiles) ? asMaskedText(fileName, found.text, found.kinds) : { ...stored, quality: "READABLE", text: found.scanText };
};

/** The phone masked its text already; here it is masked again and the text inside the PDF is checked. With a number only the masked text is kept. */
const fromDevice = async (ctx: Ctx, upload: DeviceUpload): Promise<NewSource> => {
  const masked = maskSensitive(upload.text);
  const { text } = masked;
  if (!isReadableText(text)) {throw unreadable("text");}
  const fileName = maskSensitiveNumbers(upload.fileName);
  let inFile: PdfCheck | null = null;
  if (upload.bytes !== null && text === upload.text) {
    try {
      inFile = await checkWholeDocument(ctx, "pdf", upload.bytes);
    } catch (error) {
      // The phone already read this scan. No answer is not a reason to drop it.
      if (!(error instanceof HttpError) || error.status !== 503) {throw error;}
    }
  }
  const unread = inFile === null && text === upload.text;
  if (upload.bytes !== null && (unread || (inFile !== null && !inFile.residentNumber && !inFile.holdsFiles))) {
    return { fileName, mime: "application/pdf", payload: upload.bytes, quality: "READABLE", text, pageCount: upload.pageCount, removed: null, kinds: [] };
  }
  return asMaskedText(fileName, text, joinKinds(upload.phoneKinds, masked.kinds, inFile?.kinds ?? []));
};

const insertSource = (q: Query, stored: Array<unknown>, docKind: string | null, { quality, text, pageCount, removed, kinds }: NewSource) => query(q,
  "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, object_key, doc_kind, text_quality, ocr_text, page_count, original_removed, masked_kinds) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,(SELECT array_agg(k) FROM jsonb_array_elements_text($16::jsonb) k))",
  [...stored, docKind, quality, text, pageCount, removed, JSON.stringify(kinds)]);

/**
 * The row of a new file and its ingest job, written together. When they cannot be, the object is queued for deletion,
 * unless another row uses it: the key is made of the content.
 */
const saveSource = async (ctx: Ctx, id: string, stored: Array<unknown>, objectKey: string, docKind: string | null, source: NewSource): Promise<{ jobId: string }> => {
  const save = (insert: (q: Query) => Promise<QueryResult>) => {
    const work = async (q: Query): Promise<{ jobId: string }> => {
      await insert(q);
      return enqueueIngest({ ...ctx, deps: { ...ctx.deps, query: q } }, { sourceId: id }, true);
    };
    return kickAfterCommit(() => (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work));
  };
  try {
    try {
      return await save((q) => insertSource(q, stored, docKind, source));
    } catch (error) {
      // Without its columns the text of a scan would be lost. A new transaction: the failed one takes no statement.
      if (!isUndefinedColumn(error) || source.text !== null || source.removed !== null) {throw error;}
      return await save((q) => query(q,
        "INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, status, created_at, object_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        stored));
    }
  } catch (error) {
    await query(ctx.deps.query,
      "INSERT INTO file_purges (object_key) SELECT $1::text WHERE NOT EXISTS (SELECT 1 FROM sources WHERE object_key = $1::text) ON CONFLICT (object_key) DO NOTHING",
      [objectKey]).catch(() => ignored("the storage sweep queues an object without a row"));
    throw error;
  }
};

const createSource = async (ctx: Ctx): Promise<Response> => {
  const upload = await (isMultipart(ctx.request) ? readMultipart(ctx.request) : readRaw(ctx.request));
  const source = await ("text" in upload ? fromDevice(ctx, upload) : fromFile(ctx, upload));
  const { fileName, mime, payload, quality, removed, kinds } = source;
  const sha = hex(await crypto.subtle.digest("SHA-256", payload));
  const objectKey = `sources/${ctx.user.id}/sha256/${sha}`;
  const same = (await query(ctx.deps.query, "SELECT 1 FROM sources WHERE user_id = $1 AND object_key = $2 LIMIT 1", [ctx.user.id, objectKey])).rows;
  await assertStorageRoom(ctx.deps.query, ctx.user.id, same.length > 0 ? 0 : payload.length);
  // Always a new entry, also for the same file: a client deletes the id it got when the person cancels the upload.
  const id = ctx.rowId ?? crypto.randomUUID();
  const docKind = upload.kind.trim().slice(0, 40) || null;
  const bucket = requireFilesBucket(ctx.env.FILES);
  // A queued purge may already have picked this key; drop it before the row that uses it lands.
  await query(ctx.deps.query, "DELETE FROM file_purges WHERE object_key = $1", [objectKey]);
  await bucket.put(objectKey, payload, { httpMetadata: { contentType: mime } });
  const stored = [id, ctx.user.id, fileName, mime, payload.length, sha, `db://sources/${id}`, "STORED", ctx.now.toISOString(), objectKey];
  const { jobId } = await saveSource(ctx, id, stored, objectKey, docKind, source);
  return data(201, {
    id, fileName, mimeType: mime, size: payload.length, sha256: sha, status: "STORED",
    textQuality: quality, originalRemovedReason: removed, maskedKinds: kinds, jobId,
  }, ctx.rid);
};

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

type LibraryItem = { originalRemovedReason: string | null; maskedKinds: Array<string>; id: string; fileName: string; mimeType: string; size: number; pageCount: number | null; textQuality: string; createdAt: string | null; origin: string; kind: string | null; company: string | null; postingTitle: string | null };

const kindOf = (value: unknown): string | null => (value === null || value === undefined) || value === "" ? null : String(value);

const listOf = (value: unknown): Array<string> => (Array.isArray(value) ? value.map(String) : []);

const sourceItem = (row: Row): LibraryItem => ({
  id: String(row.id), fileName: String(row.file_name), mimeType: String(row.mime_type), size: Number(row.size),
  pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
  textQuality: row.text_quality === null || row.text_quality === undefined ? "UNKNOWN" : String(row.text_quality),
  originalRemovedReason: kindOf(row.original_removed), maskedKinds: joinKinds(listOf(row.masked_kinds)),
  createdAt: ts(row.created_at),
  origin: row.origin ? String(row.origin) : "UPLOAD", kind: kindOf(row.doc_kind), company: null, postingTitle: null,
});

const documentLibraryItem = (row: Row): LibraryItem => ({
  id: String(row.id), fileName: String(row.title), mimeType: "application/json", size: 0, pageCount: null,
  textQuality: "READABLE", originalRemovedReason: null, maskedKinds: [], createdAt: ts(row.created_at), origin: "AI", kind: kindOf(row.kind),
  company: row.company === null || row.company === undefined ? null : String(row.company), postingTitle: row.posting_title === null || row.posting_title === undefined ? null : String(row.posting_title),
});

const libraryItemsNewerFirst = (a: LibraryItem, b: LibraryItem): number => {
  const byTime = rank(b.createdAt).localeCompare(rank(a.createdAt));
  return byTime || b.id.localeCompare(a.id);
};

const rank = (createdAt: unknown): string => {
  const p = parseUtc(createdAt);
  return `${p.y}-${p.mo}-${p.d}T${p.h}:${p.mi}:${p.s}.${String(p.micros).padStart(6, "0")}`;
};

const newerFirst = libraryItemsNewerFirst;

const listSources = async (ctx: Ctx): Promise<Response> => {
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
      "SELECT id, file_name, mime_type, size, page_count, origin, created_at, to_jsonb(sources)->>'doc_kind' AS doc_kind, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality, original_removed, to_jsonb(sources)->'masked_kinds' AS masked_kinds FROM sources WHERE user_id = $1" + tail(""), params),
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
    "SELECT id, file_name, mime_type, size, sha256, status, created_at, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality, original_removed, to_jsonb(sources)->'masked_kinds' AS masked_kinds FROM sources WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

const getSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const row = await loadSource(ctx, requireUuid(idRaw, "id"));
  return data(200, {
    id: String(row.id), fileName: String(row.file_name), mimeType: String(row.mime_type), size: Number(row.size),
    sha256: String(row.sha256), status: String(row.status),
    textQuality: String(row.text_quality ?? "UNKNOWN"), originalRemovedReason: kindOf(row.original_removed), maskedKinds: joinKinds(listOf(row.masked_kinds)), createdAt: ts(row.created_at),
  }, ctx.rid);
};

const LIBRARY_COLS = "id, file_name, mime_type, size, page_count, origin, created_at, to_jsonb(sources)->>'doc_kind' AS doc_kind, COALESCE(to_jsonb(sources)->>'text_quality', 'UNKNOWN') AS text_quality, original_removed, to_jsonb(sources)->'masked_kinds' AS masked_kinds";

const renameSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const body = await readObject(ctx.request);
  const fileName = textOf(typeof body.fileName === "string" ? body.fileName.trim() : body.fileName, "fileName", 1, 200);
  const row = await one(ctx.deps.query,
    `UPDATE sources SET file_name = $3 WHERE id = $1::uuid AND user_id = $2 RETURNING ${LIBRARY_COLS}`,
    [id, ctx.user.id, maskSensitiveNumbers(fileName)]);
  if (!row) {throw notFound();}
  return data(200, sourceItem(row), ctx.rid);
};

const getSourceContent = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    "SELECT file_name, object_key, mime_type, (to_jsonb(sources)->>'text_quality' = 'UNKNOWN' AND origin = 'UPLOAD') AS unchecked FROM sources WHERE id = $1 AND user_id = $2", [id, ctx.user.id]);
  if (!row) {throw notFound();}
  if (row.unchecked === true && documentKind(String(row.mime_type))) {
    throw fileNotChecked(langOf(ctx.request.headers.get("accept-language"), ctx.user.locale), id);
  }
  const key = objectKeyOf(row.object_key);
  const body = key ? await readFile(ctx.env.FILES, key) : null;
  if (!body) {throw notFound();}
  return new Response(body, {
    status: 200,
    headers: { ...downloadHeaders(String(row.file_name ?? "source")), "x-request-id": ctx.rid },
  });
};

/**
 * Career evidence that cites a source keeps the source. The CTE `used` counts that evidence of the
 * caller $1 for the source $2, and a statement that removes the source does so only when `used.n = 0`.
 */
export const CITING_EVIDENCE = "used AS (SELECT count(*)::int AS n FROM career_evidence WHERE user_id = $1 AND NOT archived AND provenance->>'sourceId' = $2::uuid::text)";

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

const deleteSource = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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
