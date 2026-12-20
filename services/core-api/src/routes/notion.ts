import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { HttpError, data, fieldError, noContent } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { JsonObject } from "../json.ts";
import { deleteImportedSources, storeImportedSource } from "../imported-sources.ts";
import type { Ctx } from "../types.ts";

const API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const MAX_TEXT = 1_000_000;

const featureOff = (): HttpError => new HttpError(403, "FEATURE_DISABLED", "notion is not enabled");
const notConfigured = (): HttpError => new HttpError(503, "NOT_CONFIGURED", "notion is not configured");

const richText = (value: unknown): string => {
  if (!Array.isArray(value)) {return "";}
  return value.map((item) => {
    const text = asJsonObject(item).plain_text;
    return typeof text === "string" ? text : "";
  }).join("");
};

const titleOf = (page: JsonObject): string => {
  const properties = asJsonObject(page.properties);
  for (const value of Object.values(properties)) {
    const property = asJsonObject(value);
    if (property.type === "title") {
      const title = richText(property.title).trim();
      if (title) {return title;}
    }
  }
  return "Notion 페이지";
};

const blockText = (block: JsonObject): string => {
  const type = typeof block.type === "string" ? block.type : "";
  const content = asJsonObject(block[type]);
  const text = richText(content.rich_text).trim();
  if (text) {return text;}
  return typeof content.title === "string" ? content.title.trim() : "";
};

const notion = async (ctx: Ctx, token: string, path: string): Promise<Response> =>
  (ctx.deps.fetch ?? fetch)(API + path, {
    headers: {
      authorization: "Bearer " + token,
      "notion-version": NOTION_VERSION,
      accept: "application/json",
    },
  });

/** K-07: read only the blocks of the page the user chose, into RAG. */
export const importNotionPage = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.NOTION_ENABLED !== "true") {throw featureOff();}
  const token = (ctx.env.NOTION_API_TOKEN || "").trim();
  if (!token) {throw notConfigured();}
  const { values } = await strictBody(ctx.request, { pageId: { kind: "str", required: true } });
  const pageId = String(values.pageId).trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(pageId)) {throw fieldError("pageId", "must be a Notion page id");}
  const pageRes = await notion(ctx, token, `/pages/${encodeURIComponent(pageId)}`);
  if (pageRes.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!pageRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
  const page = asJsonObject(await pageRes.json().catch(() => ({})));
  const blocksRes = await notion(ctx, token, `/blocks/${encodeURIComponent(pageId)}/children?page_size=100`);
  if (!blocksRes.ok) {throw new HttpError(502, "PROVIDER_ERROR", "could not read the Notion page");}
  const blocks = asJsonObject(await blocksRes.json().catch(() => ({}))).results;
  const lines: Array<string> = [];
  for (const raw of Array.isArray(blocks) ? blocks : []) {
    const line = blockText(asJsonObject(raw));
    if (line) {lines.push(line);}
  }
  const text = lines.join("\n").slice(0, MAX_TEXT);
  const title = titleOf(page);
  const url = typeof page.url === "string" ? page.url : null;
  const sourceId = await storeImportedSource(ctx.deps.query, {
    userId: ctx.user.id,
    provider: "NOTION",
    externalId: pageId,
    title,
    text,
    url,
    now: ctx.now,
  });
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "notion.imported",
    trigger: "bot_turn",
    step: "importNotionPage",
    actor: { kind: "bot_turn", userId: ctx.user.id },
    targetId: sourceId,
    args: { pageId },
  });
  return data(200, { sourceId, title, text: text.slice(0, 20_000) }, ctx.rid);
};

export const disconnectNotion = async (ctx: Ctx): Promise<Response> => {
  const deleted = await deleteImportedSources(ctx.deps.query, ctx.user.id, "NOTION");
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "notion.disconnected",
    trigger: "user",
    step: "disconnectNotion",
    actor: { kind: "user", userId: ctx.user.id },
    args: { deleted },
  });
  return noContent(ctx.rid);
};

export const dispatchNotion = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/integrations/notion/import" && ctx.request.method === "POST") {
    return importNotionPage(ctx);
  }
  if (path === "/api/v1/integrations/notion" && ctx.request.method === "DELETE") {
    return disconnectNotion(ctx);
  }
  return null;
};