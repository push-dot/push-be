import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { HttpError, data, fieldError } from "../http.ts";
import { asJsonObject } from "../json.ts";
import { storeImportedSource } from "../imported-sources.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import type { Ctx } from "../types.ts";
import { googleDriveToken } from "./integrations.ts";

const DRIVE_API = "https://www.googleapis.com/drive/v3/files/";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const MAX_TEXT = 1_000_000;

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "google drive is not enabled");

const fileText = async (ctx: Ctx, token: string, fileId: string, mimeType: string): Promise<string> => {
  const http = ctx.deps.fetch ?? fetch;
  const headers = { authorization: "Bearer " + token };
  const url = mimeType === GOOGLE_DOC
    ? `${DRIVE_API}${encodeURIComponent(fileId)}/export?mimeType=text/plain`
    : `${DRIVE_API}${encodeURIComponent(fileId)}?alt=media`;
  const res = await http(url, { headers });
  if (res.status === 404) {throw notFound();}
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Drive file");}
  return (await res.text()).slice(0, MAX_TEXT);
};

/** K-06: import one file the user picked with the drive.file scope into RAG. */
export const importDriveFile = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.GOOGLE_DRIVE_ENABLED !== "true") {throw featureOff();}
  const { values } = await strictBody(ctx.request, { fileId: { kind: "str", required: true } });
  const fileId = String(values.fileId).trim();
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(fileId)) {throw fieldError("fileId", "must be a Drive file id");}
  const token = await googleDriveToken(ctx);
  const http = ctx.deps.fetch ?? fetch;
  const metaRes = await http(
    `${DRIVE_API}${encodeURIComponent(fileId)}?fields=id,name,mimeType,webViewLink`,
    { headers: { authorization: "Bearer " + token } },
  );
  if (metaRes.status === 404) {throw notFound();}
  if (!metaRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Drive file");}
  const meta = asJsonObject(await metaRes.json().catch(() => ({})));
  const mimeType = typeof meta.mimeType === "string" ? meta.mimeType : "";
  const title = (typeof meta.name === "string" && meta.name.trim()) || "Drive 파일";
  if (mimeType !== GOOGLE_DOC && !mimeType.startsWith("text/") && mimeType !== "application/json") {
    throw new HttpError(415, "UNSUPPORTED_FILE", "only text and Google Docs files can be imported");
  }
  const text = await fileText(ctx, token, fileId, mimeType);
  const url = typeof meta.webViewLink === "string" ? meta.webViewLink : null;
  const sourceId = await storeImportedSource(ctx.deps.query, {
    userId: ctx.user.id,
    provider: "GOOGLE_DRIVE",
    externalId: fileId,
    title,
    text,
    url,
    now: ctx.now,
  });
  await enqueueIngest(ctx, { sourceId });
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "drive.imported",
    trigger: "bot_turn",
    step: "importDriveFile",
    actor: { kind: "bot_turn", userId: ctx.user.id },
    targetId: sourceId,
    args: { fileId },
  });
  return data(200, { sourceId, title, text: text.slice(0, 20_000) }, ctx.rid);
};

export const dispatchDrive = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/integrations/drive/import" && ctx.request.method === "POST") {
    return importDriveFile(ctx);
  }
  return null;
};