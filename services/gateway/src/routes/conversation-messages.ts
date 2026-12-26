import { formatJsonTimestamp, pyJson } from "../time.ts";
import type { Deps, FrontEnv } from "../types.ts";
import { conditional, errorResponse, fieldError, freshRead, jsonResponse, jsonRows, pageLimit, parseUuid, USER_CACHE_CONTROL } from "../http.ts";
import { interpretAuth, rememberBag, revalidateAuth, requireUser, tokenContext } from "../middleware/auth.ts";
import { rateParams } from "../middleware/ratelimit.ts";
import { MESSAGE_ROWS, MESSAGES_SQL, queryToleratingCompany } from "../middleware/ratelimit-sql.ts";
import { SCOPED_FOUND, present, pageBody, cursorPair, rowOf } from "./conversation-shared.ts";
import type { Row } from "./conversation-shared.ts";
import { errorForLog } from "../error-log.ts";

const SCOPED_MESSAGES_SQL = SCOPED_FOUND + ", page AS ("
  + "SELECT m.id, m.conversation_id, m.role, m.text, m.attachments, m.operation_id, m.created_at "
  + "FROM messages m JOIN found ON found.id = m.conversation_id "
  + "WHERE (found.company_id IS NOT NULL OR m.user_id = $2::uuid) "
  + "AND ($4::timestamptz IS NULL OR (m.created_at, m.id) < ($4::timestamptz, $5::uuid)) "
  + "ORDER BY m.created_at DESC, m.id DESC LIMIT $6"
  + ") SELECT (SELECT id FROM found) AS conversation_id, " + MESSAGE_ROWS;

export const isBotThread = async (deps: Deps, conversationId: string): Promise<boolean> =>
  (await deps.query("SELECT 1 FROM conversations WHERE id = $1::uuid AND bot_id IS NOT NULL", [conversationId])).length > 0;

// push-agent owns a company's conversations and push-bot the rest. Without AGENT_ORIGIN one AI service answers both, so nothing is asked.
export const aiOriginFor = async (env: FrontEnv, deps: Deps, conversationId: string | null): Promise<string> => {
  const agent = (env.AGENT_ORIGIN || "").trim();
  if (!agent || !conversationId) {return env.AI_ORIGIN || "";}
  const company = await deps.query("SELECT 1 FROM conversations WHERE id = $1::uuid AND company_id IS NOT NULL", [conversationId]);
  return company.length > 0 ? agent : env.AI_ORIGIN || "";
};

async function listMessagesFor(deps: Deps, userId: string, id: string, cursor: { at: string | null; id: string | null }, limit: number, rid: string, companyId: string | null): Promise<Response> {
  const rows = await deps.query(SCOPED_MESSAGES_SQL, [id, userId, companyId, cursor.at, cursor.id, limit + 1]);
  if (!present(rows[0]?.conversation_id)) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
  const page = jsonRows(rows[0].rows);
  return jsonResponse(200, pageBody(page, limit, messageJson(await storedFiles(deps, id, page))), rid);
}

export async function listMessages(request: Request, env: FrontEnv, deps: Deps, url: URL, rawId: string, rid: string, limits: { user: number; public: number; windowMs: number }, now: () => Date): Promise<Response> {
  const id = parseUuid(rawId);
  if (!id) {return fieldError("id", "must be a UUID", rid);}
  const page = pageLimit(url, rid);
  if (page instanceof Response) {return page;}
  const cursor = cursorPair(url, rid);
  if (cursor instanceof Response) {return cursor;}
  const ctx = await tokenContext(request, env, deps, rid, limits, now);
  if (ctx instanceof Response) {return ctx;}
  if (ctx.user || ctx.revalidate) {
    const user = ctx.user ?? await revalidateAuth(ctx, env, deps, rid);
    if (user instanceof Response) {return user;}
    try {
      return await freshRead(
        await listMessagesFor(deps, user.id, id, cursor, page.limit, rid, user.companyId),
        request, rid);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  if (ctx.dev) {
    const user = await requireUser(request, env, deps, rid, limits, now);
    if (user instanceof Response) {return user;}
    try {
      return await listMessagesFor(deps, user.id, id, cursor, page.limit, rid, user.companyId);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  try {
    const rows = await queryToleratingCompany(deps.query, MESSAGES_SQL, [
      ...rateParams(ctx.hash, ctx.moment, limits.user, ctx.batch, ctx.release),
      id, cursor.at, cursor.id, page.limit + 1,
    ]);
    const user = interpretAuth(rows, ctx.moment, limits.user, limits.windowMs, ctx.cacheKey, true, rid, deps, rememberBag(ctx, env));
    if (user instanceof Response) {return user;}
    const conversationId = rows[0]?.conversation_id;
    if ((conversationId === null || conversationId === undefined) || conversationId === "") {
      return errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    const messages = jsonRows(rows[0]?.rows);
    const text = pyJson(pageBody(messages, page.limit, messageJson(await storedFiles(deps, String(conversationId), messages))));
    return conditional(text, request, rid, USER_CACHE_CONTROL);
  } catch {
    const user = await requireUser(request, env, deps, rid, limits, now);
    if (user instanceof Response) {return user;}
    try {
      return await listMessagesFor(deps, user.id, id, cursor, page.limit, rid, user.companyId);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
}

type StoredFile = { fileName: string; size: number };
type ApplicationChip = { title: string; documentTitles: Array<string> };
type StoredAttachments = { files: Map<string, StoredFile>; applications: Map<string, ApplicationChip> };

// Company conversations only. A personal conversation has a null company_id, so the join matches nothing.
const APPLICATION_CHIPS_SQL = `SELECT a.id, u.display_name,
  COALESCE((
    SELECT json_agg(docs.title ORDER BY docs.ord, docs.title)
    FROM (
      SELECT s.title, 0 AS ord FROM application_snapshots s WHERE s.application_id = a.id
      UNION
      SELECT f.file_name, 1 AS ord FROM application_files f WHERE f.application_id = a.id
    ) docs
  ), '[]'::json) AS document_titles
 FROM applications a
 JOIN jobs j ON j.id = a.job_id
 JOIN job_postings p ON p.id = j.source_posting_id
 JOIN conversations c ON c.id = $1::uuid AND c.company_id IS NOT NULL AND c.company_id = p.company_id
 JOIN users u ON u.id = a.user_id
 WHERE a.id = ANY($2::uuid[])
  AND EXISTS (SELECT 1 FROM application_events ae WHERE ae.application_id = a.id AND ae.type = 'APPLIED')`;

function chipTitles(value: unknown): Array<string> {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw)) {return [];}
  return raw.map((item) => String(item ?? ""));
}

function attachmentList(raw: unknown): Array<unknown> {
  let attachments = raw;
  if (typeof attachments === "string") {
    try { attachments = JSON.parse(attachments); } catch { attachments = []; }
  }
  return Array.isArray(attachments) ? attachments : [];
}

async function storedFiles(deps: Deps, conversationId: string, messages: Array<Row>): Promise<StoredAttachments> {
  const files: Map<string, StoredFile> = new Map();
  const applications: Map<string, ApplicationChip> = new Map();
  const ids = new Set<string>();
  const applicationIds = new Set<string>();
  for (const message of messages) {
    for (const raw of attachmentList(message.attachments)) {
      if (!raw || typeof raw !== "object") {continue;}
      const item = rowOf(Object.entries(raw));
      const id = parseUuid(String(item.id ?? ""));
      if (!id) {continue;}
      ids.add(id);
      if (String(item.type ?? "") === "APPLICATION") {applicationIds.add(id);}
    }
  }
  if (ids.size) {
    try {
      const rows = await deps.query(
        "SELECT id, file_name, size FROM conversation_attachments WHERE conversation_id = $1::uuid AND id = ANY($2::uuid[])",
        [conversationId, [...ids]],
      );
      for (const row of rows) {files.set(String(row.id), { fileName: String(row.file_name), size: Number(row.size) });}
    } catch (error) {
      console.error(`attachment names and sizes not read: ${errorForLog(error)}`);
    }
  }
  if (applicationIds.size) {
    try {
      const rows = await deps.query(APPLICATION_CHIPS_SQL, [conversationId, [...applicationIds]]);
      for (const row of rows) {
        applications.set(String(row.id).toLowerCase(), {
          title: String(row.display_name ?? ""),
          documentTitles: chipTitles(row.document_titles),
        });
      }
    } catch (error) {
      console.error(`application titles not read: ${errorForLog(error)}`);
    }
  }
  return { files, applications };
}

const messageJson = (stored: StoredAttachments) => (row: Row) => ({
  id: String(row.id),
  conversationId: String(row.conversation_id),
  role: String(row.role),
  text: String(row.text ?? ""),
  attachments: attachmentList(row.attachments)
    .map((raw) => attachmentJson(raw, stored))
    .filter((item) => item !== null),
  operationId: (row.operation_id === null || row.operation_id === undefined) ? null : String(row.operation_id),
  createdAt: formatJsonTimestamp(row.created_at),
});

type AttachmentOut = {
  type: string; id: string; documentId?: string; title?: string; fileName?: string; size?: number; documentTitles?: Array<string>;
};

function attachmentJson(raw: unknown, stored: StoredAttachments): AttachmentOut | null {
  const a = (raw && typeof raw === "object") ? rowOf(Object.entries(raw)) : {};
  const title = (a.title === null || a.title === undefined) ? "" : String(a.title);
  const name = String(a.name ?? a.fileName ?? "");
  const mime = String(a.mime ?? a.mimeType ?? "");
  if (title.toLowerCase().endsWith(".md") || name.toLowerCase().endsWith(".md") || mime.toLowerCase() === "text/markdown") {
    return null;
  }
  const out: AttachmentOut = { type: String(a.type ?? ""), id: String(a.id ?? "") };
  if ((a.documentId !== null && a.documentId !== undefined)) {out.documentId = String(a.documentId);}
  if ((a.title !== null && a.title !== undefined)) {out.title = String(a.title);}
  const file = stored.files.get(parseUuid(String(out.id)) ?? "");
  if (file) {Object.assign(out, file);}
  if (String(out.type) === "APPLICATION") {
    const chip = stored.applications.get(parseUuid(String(out.id)) ?? "");
    if (chip) {
      out.title = chip.title;
      out.documentTitles = chip.documentTitles;
    }
  }
  return out;
}
