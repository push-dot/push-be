import { maskSensitiveNumbers } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { removalReason } from "../../../../packages/contracts/src/sensitive-kinds.ts";
import { isUnique, one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { attachmentObjectKey, objectKeyOf, readFile, requireFilesBucket } from "../files.ts";
import { HttpError, data, downloadHeaders, requireUuid } from "../http.ts";
import { assertPlanAllows } from "../jobs/config.ts";
import { kickAfterCommit } from "../jobs/enqueue.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import type { Ctx } from "../types.ts";
import { DOCUMENT_MAX_BYTES, assertCompanyStorageRoom, declaredTooLarge, isPdf, maskedTextName } from "../upload-rules.ts";
import { readForm } from "./recruiting-shared.ts";
import { checkUploadedDocument } from "../pdf-check.ts";
import { memberOfCaller } from "./conversation-shared.ts";
import { ignored } from "../ignored.ts";

export const postAttachment = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const conversationId = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query,
    "SELECT c.id, c.company_id, co.plan, co.verified_at FROM conversations c JOIN company_members m ON m.company_id = c.company_id AND m.user_id = $2 JOIN companies co ON co.id = c.company_id WHERE c.id = $1",
    [conversationId, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if ((row.verified_at === null || row.verified_at === undefined)) {
    throw new HttpError(403, "BUSINESS_NOT_VERIFIED", "company is not verified");
  }
  assertPlanAllows(row.plan, "pdf_attachment");
  if (declaredTooLarge(ctx.request, DOCUMENT_MAX_BYTES)) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "file must be at most 20 MiB", { field: "file" });
  }
  const form = await readForm(ctx.request);
  const file = form.get("file");
  if (!(file instanceof File)) {
    throw new HttpError(400, "VALIDATION_ERROR", "file is required", { field: "file" });
  }
  if (file.size > DOCUMENT_MAX_BYTES) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "file must be at most 20 MiB", { field: "file" });
  }
  const content = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(content)) {
    throw new HttpError(400, "VALIDATION_ERROR", "only pdf files are accepted", { field: "file" });
  }
  // Nobody can look at a scanned page, so no such file is kept. With a sensitive number or a file inside only the masked text is.
  const found = await checkUploadedDocument(ctx, "pdf", content);
  const masked = found.residentNumber || found.holdsFiles ? found.text : null;
  const mime = masked === null ? "application/pdf" : "text/plain";
  const stored = masked === null ? content : new TextEncoder().encode(masked);
  const fileName = masked === null ? file.name : maskedTextName(file.name);
  await assertCompanyStorageRoom(ctx.deps.query, String(row.company_id), stored.byteLength);
  const id = ctx.rowId ?? crypto.randomUUID();
  const bucket = requireFilesBucket(ctx.env.FILES);
  const key = attachmentObjectKey(conversationId, id);
  await bucket.put(key, stored, { httpMetadata: { contentType: mime } });
  try {
    const work = async (q: Query): Promise<void> => {
      await query(q,
        "INSERT INTO conversation_attachments (id, conversation_id, company_id, file_name, mime_type, object_key, size, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [id, conversationId, String(row.company_id), maskSensitiveNumbers(fileName), mime, key, stored.byteLength, ctx.user.id]);
      await enqueueIngest({ ...ctx, deps: { ...ctx.deps, query: q } }, { attachmentId: id }, true);
    };
    await kickAfterCommit(() => (ctx.deps.transaction ?? ((run: typeof work) => run(ctx.deps.query)))(work));
  } catch (error) {
    // A key that ran again has the first run's object key.
    if (!isUnique(error)) {await bucket.delete(key).catch(() => ignored("the storage sweep removes an object without a row"));}
    throw error;
  }
  return data(201, {
    id, fileName: maskSensitiveNumbers(fileName), mimeType: mime, size: stored.byteLength,
    originalRemovedReason: masked === null ? null : removalReason(found.kinds), maskedKinds: found.kinds,
  }, ctx.rid);
};

const artifactName = (raw: string): string => {
  let name: string;
  try { name = decodeURIComponent(raw); } catch { throw new HttpError(400, "VALIDATION_ERROR", "invalid artifact name"); }
  if (!name || name.startsWith(".") || /[/\\\0]/.test(name) || name.includes("..")) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid artifact name");
  }
  return name;
};

const ARTIFACT_SQL = "SELECT object_key, body FROM workspace_files"
  + " WHERE conversation_id = $1 AND name = $3 AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = $1 AND ((c.company_id IS NULL AND c.user_id = $2) OR ("
  + memberOfCaller("c.company_id", "$2") + ")))";

/** GET /conversations/:id/artifacts/:name — bytes of one harness artifact from workspace_files. */
export const getArtifact = async (ctx: Ctx, idRaw: string, nameRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const name = artifactName(nameRaw);
  const row = await one(ctx.deps.query, ARTIFACT_SQL, [id, ctx.user.id, name]);
  const key = objectKeyOf(row?.object_key);
  const stored = key ? await readFile(ctx.env.FILES, key) : null;
  const bytes = stored ?? (typeof row?.body === "string" ? new TextEncoder().encode(row.body) : null);
  if (!bytes) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { ...downloadHeaders(name), "x-request-id": ctx.rid },
  });
};
