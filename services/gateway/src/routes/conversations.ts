import { formatJsonTimestamp, pyJson } from "../time.ts";
import type { Deps, FrontEnv } from "../types.ts";
import { asBool, conditional, errorResponse, fieldError, freshRead, jsonResponse, jsonRows, pageLimit, parseUuid, USER_CACHE_CONTROL } from "../http.ts";
import { interpretAuth, rememberBag, revalidateAuth, requireUser, tokenContext } from "../middleware/auth.ts";
import { rateParams } from "../middleware/ratelimit.ts";
import { conversationRowSelect, employerOwnerPc, LIST_SQL, personalOwnerPc, queryToleratingCompany } from "../middleware/ratelimit-sql.ts";
import { pageBody, cursorPair } from "./conversation-shared.ts";
import type { Row } from "./conversation-shared.ts";

const likePattern = (raw: string | null): string | null => {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {return null;}
  return `%${trimmed.replaceAll(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
};

async function listConversationsFor(deps: Deps, ownerId: string, appId: string | null, cursor: { at: string | null; id: string | null }, limit: number, rid: string, audience: "PERSONAL" | "EMPLOYER" = "PERSONAL", q: string | null = null, archived = false): Promise<Response> {
  let filterSql = "";
  const params: Array<unknown> = [ownerId];
  if (appId) {
    params.push(appId);
    filterSql += ` AND c.application_id = $${params.length}::uuid`;
  }
  if (cursor.at && cursor.id) {
    params.push(cursor.at, cursor.id);
    filterSql += ` AND (c.updated_at, c.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q);
  const qRef = `$${params.length}`;
  filterSql += ` AND (${qRef}::text IS NULL OR c.title ILIKE ${qRef} ESCAPE '\\' OR COALESCE(last_msg.text, '') ILIKE ${qRef} ESCAPE '\\')`;
  params.push(limit + 1);
  const ownerSql = audience === "EMPLOYER"
    ? "company_id = $1::uuid"
    : "user_id = $1::uuid AND company_id IS NULL AND c.bot_id IS NULL";
  const ownerPc = audience === "EMPLOYER" ? employerOwnerPc("$1") : personalOwnerPc("$1");
  const rows = await deps.query(
    conversationRowSelect(ownerPc)
    + "WHERE " + ownerSql + " AND c.archived = " + (archived ? "true" : "false")
    + filterSql
    + ` ORDER BY c.updated_at DESC, c.id DESC LIMIT $${params.length}`,
    params,
  );
  return jsonResponse(200, pageBody(rows, limit, conversationJson), rid);
}

export async function getConversation(request: Request, env: FrontEnv, deps: Deps, rawId: string, rid: string, limits: { user: number; public: number; windowMs: number }, now: () => Date): Promise<Response> {
  const id = parseUuid(rawId);
  if (!id) {return fieldError("id", "must be a UUID", rid);}
  const user = await requireUser(request, env, deps, rid, limits, now);
  if (user instanceof Response) {return user;}
  try {
    const rows = await deps.query(
      conversationRowSelect(personalOwnerPc("$2"))
      + "WHERE c.id = $1::uuid AND c.user_id = $2::uuid AND c.company_id IS NULL",
      [id, user.id],
    );
    if (!rows[0]) {return errorResponse(404, "NOT_FOUND", "resource not found", rid);}
    return await freshRead(jsonResponse(200, { data: conversationJson(rows[0]) }, rid), request, rid);
  } catch {
    return errorResponse(500, "INTERNAL", "internal error", rid);
  }
}

export async function listConversations(request: Request, env: FrontEnv, deps: Deps, url: URL, rid: string, limits: { user: number; public: number; windowMs: number }, now: () => Date): Promise<Response> {
  const page = pageLimit(url, rid);
  if (page instanceof Response) {return page;}
  const appRaw = url.searchParams.get("applicationId") || "";
  let appId: string | null = null;
  if (appRaw) {
    appId = parseUuid(appRaw);
    if (!appId) {return fieldError("applicationId", "must be a UUID", rid);}
  }
  const cursor = cursorPair(url, rid);
  if (cursor instanceof Response) {return cursor;}
  const q = likePattern(url.searchParams.get("q"));
  const archived = url.searchParams.get("archived") === "true";
  if (url.searchParams.get("audience") === "EMPLOYER") {
    const user = await requireUser(request, env, deps, rid, limits, now);
    if (user instanceof Response) {return user;}
    if (!user.companyId) {
      return errorResponse(403, "BUSINESS_NOT_VERIFIED", "company is not verified", rid);
    }
    try {
      return await listConversationsFor(deps, user.companyId, appId, cursor, page.limit, rid, "EMPLOYER", q, archived);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  const ctx = await tokenContext(request, env, deps, rid, limits, now);
  if (ctx instanceof Response) {return ctx;}
  if (ctx.user || ctx.revalidate) {
    const user = ctx.user ?? await revalidateAuth(ctx, env, deps, rid);
    if (user instanceof Response) {return user;}
    try {
      return await freshRead(
        await listConversationsFor(deps, user.id, appId, cursor, page.limit, rid, "PERSONAL", q, archived),
        request, rid);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  if (ctx.dev) {
    const user = await requireUser(request, env, deps, rid, limits, now);
    if (user instanceof Response) {return user;}
    try {
      return await listConversationsFor(deps, user.id, appId, cursor, page.limit, rid, "PERSONAL", q, archived);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
  try {
    const rows = await queryToleratingCompany(deps.query, archived ? LIST_SQL.replace("AND c.archived = false ", "AND c.archived = true ") : LIST_SQL, [
      ...rateParams(ctx.hash, ctx.moment, limits.user, ctx.batch, ctx.release),
      appId, cursor.at, cursor.id, page.limit + 1, q,
    ]);
    const user = interpretAuth(rows, ctx.moment, limits.user, limits.windowMs, ctx.cacheKey, true, rid, deps, rememberBag(ctx, env));
    if (user instanceof Response) {return user;}
    const text = pyJson(pageBody(jsonRows(rows[0]?.rows), page.limit, conversationJson));
    return conditional(text, request, rid, USER_CACHE_CONTROL);
  } catch {
    const user = await requireUser(request, env, deps, rid, limits, now);
    if (user instanceof Response) {return user;}
    try {
      return await listConversationsFor(deps, user.id, appId, cursor, page.limit, rid, "PERSONAL", q, archived);
    } catch {
      return errorResponse(500, "INTERNAL", "internal error", rid);
    }
  }
}

function conversationJson(row: Row) {
  return {
    id: String(row.id),
    revision: Number(row.revision),
    applicationId: (row.application_id === null || row.application_id === undefined) ? null : String(row.application_id),
    title: String(row.title ?? ""),
    pinned: asBool(row.pinned),
    createdAt: formatJsonTimestamp(row.created_at),
    updatedAt: formatJsonTimestamp(row.updated_at),
    status: (row.status === null || row.status === undefined) || row.status === "" ? "DONE" : String(row.status),
    queuePosition: (row.queue_position === null || row.queue_position === undefined) ? null : Number(row.queue_position),
    lastLine: (row.last_line === null || row.last_line === undefined) || row.last_line === "" ? null : String(row.last_line),
    lastMessagePreview: String(row.last_message_preview ?? "").slice(0, 140),
    createdBy: { displayName: String(row.display_name ?? "") },
    postingId: (row.posting_id === null || row.posting_id === undefined) || row.posting_id === "" ? null : String(row.posting_id),
  };
}
