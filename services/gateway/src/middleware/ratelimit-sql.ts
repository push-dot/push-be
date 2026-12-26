import type { Deps } from "../types.ts";

export type Row = Awaited<ReturnType<Deps["query"]>>[number];

const missingCompanyTable = (err: unknown): boolean => {
  const fields = typeof err === "object" && err !== null ? err : {};
  const code = "code" in fields && typeof fields.code === "string" ? fields.code : "";
  const message = "message" in fields && typeof fields.message === "string" ? fields.message : "";
  const text = `${code} ${message} ${String(err)}`;
  return code === "42P01" || code === "42703" || /42P01|42703|relation .* does not exist|column .* does not exist/i.test(text);
};

const FIRST_USE = "UPDATE access_tokens SET first_used_at = now() WHERE token_hash = $1 AND first_used_at IS NULL AND expires_at > now() RETURNING id";
const STILL_ALIVE = "SELECT expires_at > now() AS alive FROM access_tokens WHERE token_hash = $1";

/**
 * The first accepted use of an access token is written before the request goes on or anything is cached. `params[0]`
 * is the token hash. A token ended since it was read comes back as expired, a removed one as no row.
 */
const markFirstUse = async (run: Deps["query"], rows: Array<Row>, params: Array<unknown>): Promise<Array<Row>> => {
  const unused = rows[0]?.unused;
  if (unused !== true && unused !== "t") {return rows;}
  if ((await run(FIRST_USE, [params[0]])).length) {return rows;}
  const [token] = await run(STILL_ALIVE, [params[0]]);
  if (!token) {return [];}
  return token.alive === true || token.alive === "t" ? rows : [{ ...rows[0], expires_at: "1970-01-01T00:00:00.000000Z" }];
};

const queryRows = async (run: Deps["query"], sql: string, params: Array<unknown>): Promise<Array<Row>> => {
  try {
    return await run(sql, params);
  } catch (error) {
    if (!sql.includes("company_members") || !missingCompanyTable(error)) {throw error;}
    const fallback = sql
      .replaceAll("m.company_id, m.role AS company_role", "NULL::uuid AS company_id, NULL::text AS company_role")
      .replaceAll(" LEFT JOIN company_members m ON m.user_id = u.id", "")
      .replaceAll("LEFT JOIN company_members m ON m.user_id = u.id", "");
    if (fallback === sql || fallback.includes("company_members")) {throw error;}
    return run(fallback, params);
  }
};

export const queryToleratingCompany = async (run: Deps["query"], sql: string, params: Array<unknown>): Promise<Array<Row>> =>
  markFirstUse(run, await queryRows(run, sql, params), params);
// The update runs only while the row is still under the limit, so a 429
// does not keep incrementing the counter. An empty RETURNING means full.
export const RATE_SQL = "INSERT INTO rate_limits (bucket, hits, expires_at) "
  + "VALUES ($1, 1, to_timestamp($2::double precision)) "
  + "ON CONFLICT (bucket) DO UPDATE SET hits = rate_limits.hits + 1 "
  + "WHERE rate_limits.hits < $3 "
  + "RETURNING hits";

// Timestamps stay text. A JS Date only has milliseconds, so the Neon driver
// turned `...644999` into `...644000` and made ETags and cursors unstable.
const TS_FMT = "YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"";
export function tsText(expr: string): string {
  return "to_char(" + expr + " AT TIME ZONE 'UTC', '" + TS_FMT + "')";
}

// Auth and the user bucket are one Neon HTTP call. A separate upsert was
// a serial round trip on every authenticated GET (~270ms). The bucket is
// still `user:{id}:{minute}`, shared with the Python worker. An expired
// token is selected but not counted. A full bucket returns hits NULL.
// True only while the column exists and is empty, so these reads also work before migration 0202.
const UNUSED = "to_jsonb(t) @> '{\"first_used_at\":null}' AS unused";

export const AUTH_SQL = "SELECT u.id, u.display_name, u.locale, "
  + tsText("u.created_at") + " AS created_at, "
  + tsText("t.expires_at") + " AS expires_at, "
  + "u.is_employer, u.email, u.provider, u.plan, m.company_id, m.role AS company_role, " + UNUSED + " "
  + "FROM access_tokens t JOIN users u ON u.id = t.user_id "
  + "LEFT JOIN company_members m ON m.user_id = u.id WHERE t.token_hash = $1";

// Auth and a quota lease are one Neon HTTP call. $4 is the read cap (the
// shared limit minus write headroom). $6 is the batch, $7 is unused hits
// from an expired lease. The upsert adds at most that batch, after giving
// the unused hits back, and never moves hits past the cap. As the row nears
// the cap the grant shrinks to max(1, room / 16) so one isolate cannot
// take a tail it will not serve. `granted` is the increment this statement
// applied. It is written into the sweep-only expiry (whole seconds past $3)
// by the same UPDATE that changes hits. A prior read of hits cannot be
// subtracted: the statement snapshot stays stale while the row lock waits.
const LEASE_AFTER = "GREATEST(0, rate_limits.hits - GREATEST($7::int, 0))";
const LEASE_ROOM = `GREATEST(0, $4::int - ${LEASE_AFTER})`;
const LEASE_SHRINK = `CASE WHEN ${LEASE_ROOM} = 0 THEN 0 ELSE GREATEST(1, ${LEASE_ROOM} / 16) END`;
const LEASE_UPDATE = `LEAST($6::int, ${LEASE_ROOM}, ${LEASE_SHRINK})`;
const LEASE_INSERT = "LEAST($6::int, $4::int, CASE WHEN $4::int = 0 THEN 0 ELSE GREATEST(1, $4::int / 16) END)";
const AUTH_RATE_PREFIX = "WITH auth AS ("
  + "SELECT u.id, u.display_name, u.locale, "
  + tsText("u.created_at") + " AS created_at, "
  + tsText("t.expires_at") + " AS expires_at, t.expires_at AS token_expires, "
  + "u.is_employer, u.email, u.provider, u.plan, m.company_id, m.role AS company_role, " + UNUSED + " "
  + "FROM access_tokens t JOIN users u ON u.id = t.user_id "
  + "LEFT JOIN company_members m ON m.user_id = u.id WHERE t.token_hash = $1"
  + "), live AS ("
  + "SELECT id FROM auth WHERE token_expires >= to_timestamp($5::double precision)"
  + "), bumped AS ("
  + "INSERT INTO rate_limits (bucket, hits, expires_at) "
  + "SELECT 'user:' || auth.id::text || ':' || $2::text, "
  + `${LEASE_INSERT}, to_timestamp($3::double precision) + ${LEASE_INSERT} * interval '1 second' `
  + "FROM auth JOIN live ON live.id = auth.id "
  + "ON CONFLICT (bucket) DO UPDATE SET "
  + `hits = ${LEASE_AFTER} + ${LEASE_UPDATE}, `
  + `expires_at = to_timestamp($3::double precision) + ${LEASE_UPDATE} * interval '1 second' `
  + "WHERE $7::int > 0 OR rate_limits.hits < $4::int "
  + "RETURNING hits, "
  + "(EXTRACT(EPOCH FROM expires_at) - $3::double precision)::bigint AS granted"
  + ") ";

const AUTH_COLUMNS = "auth.id, auth.display_name, auth.locale, auth.created_at, auth.expires_at, "
  + "auth.is_employer, auth.email, auth.provider, auth.plan, auth.company_id, auth.company_role, auth.unused, "
  + "(SELECT hits FROM bumped) AS hits, "
  + "(SELECT granted FROM bumped) AS granted";

export const AUTH_RATE_SQL = AUTH_RATE_PREFIX
  + "SELECT " + AUTH_COLUMNS + " FROM auth";

// Owner scope on conversations alias `pc` for list enrichment CTEs.
export const personalOwnerPc = (ownerParam: string): string =>
  `pc.user_id = ${ownerParam}::uuid AND pc.company_id IS NULL`;
export const employerOwnerPc = (ownerParam: string): string =>
  `pc.company_id = ${ownerParam}::uuid`;
/** Join `live` inside aux CTEs (LIST_SQL); do not reference `live` only in a WHERE fragment. */
export const liveOwnerJoin = "INNER JOIN live ON live.id = pc.user_id AND pc.company_id IS NULL";

type ConversationListAux = { ownerWhere: string; liveJoin?: string };

/** One owner-scoped scan of pending jobs; queue_position counts jobs, not conversations. */
export function conversationListAuxCtes(spec: ConversationListAux | string): string {
  const ownerWhere = typeof spec === "string" ? spec : spec.ownerWhere;
  const liveJoin = typeof spec === "string" ? "" : (spec.liveJoin ?? "");
  const ownerTail = ownerWhere ? ` AND ${ownerWhere}` : "";
  const pcJobs = "INNER JOIN conversations pc ON pc.id = j.conversation_id" + (liveJoin ? ` ${liveJoin}` : "");
  const pcApprovals = "INNER JOIN conversations pc ON pc.id = a.conversation_id" + (liveJoin ? ` ${liveJoin}` : "");
  return "owner_pending AS ("
    + "SELECT j.id, j.conversation_id, j.created_at FROM chat_jobs j " + pcJobs + " "
    + "WHERE j.status = 'PENDING'" + ownerTail
    + "), queue_rank AS ("
    + "SELECT cm.conversation_id, COUNT(op.id)::int AS queue_position "
    + "FROM (SELECT conversation_id, MIN(created_at) AS at FROM owner_pending GROUP BY conversation_id) cm "
    + "LEFT JOIN owner_pending op ON op.created_at < cm.at "
    + "GROUP BY cm.conversation_id"
    + "), needs_approval AS ("
    + "SELECT DISTINCT a.conversation_id FROM approvals a " + pcApprovals + " "
    + "WHERE a.status = 'PENDING' AND (a.expires_at IS NULL OR a.expires_at > now())" + ownerTail
    + "), active_chat AS ("
    + "SELECT DISTINCT j.conversation_id FROM chat_jobs j " + pcJobs + " "
    + "WHERE j.status IN ('PENDING', 'RUNNING')" + ownerTail
    + ")";
}

/** LIST_SQL auth+list path: owner filter comes from joining `live`, not a bare `live.id` predicate. */
export const conversationListAuxCtesForLive = (): string =>
  conversationListAuxCtes({ ownerWhere: "", liveJoin: liveOwnerJoin });

export const LAST_MSG_LATERAL = "LEFT JOIN LATERAL (SELECT m.text FROM messages m WHERE m.conversation_id = c.id "
  + "ORDER BY m.created_at DESC, m.id DESC LIMIT 1) last_msg ON true ";

export const CONVERSATION_ENRICHMENT_JOINS = "LEFT JOIN queue_rank qr ON qr.conversation_id = c.id "
  + "LEFT JOIN needs_approval na ON na.conversation_id = c.id "
  + "LEFT JOIN active_chat ac ON ac.conversation_id = c.id "
  + "LEFT JOIN LATERAL ("
  + "SELECT NULLIF(a.title, '') AS title FROM approvals a "
  + "WHERE a.conversation_id = c.id AND a.status = 'PENDING' "
  + "AND (a.expires_at IS NULL OR a.expires_at > now()) ORDER BY a.created_at DESC LIMIT 1"
  + ") appr_last ON true "
  + "LEFT JOIN LATERAL ("
  + "SELECT j.id AS job_id FROM chat_jobs j "
  + "WHERE j.conversation_id = c.id AND j.status IN ('PENDING', 'RUNNING') "
  + "ORDER BY j.created_at DESC LIMIT 1"
  + ") active_j ON true "
  + "LEFT JOIN LATERAL ("
  + "SELECT NULLIF(COALESCE(NULLIF(concat_ws(' · ', NULLIF(e.payload->>'summary', ''), NULLIF(e.payload->>'target', '')), ''), "
  + "e.payload->>'text'), '') AS line FROM chat_events e "
  + "WHERE e.job_id = active_j.job_id AND e.type IN ('status', 'tool') ORDER BY e.id DESC LIMIT 1"
  + ") event_last ON true ";

// A waiting card's title first, else the newest progress line of a queued or running job.
export const LAST_LINE = "COALESCE(appr_last.title, event_last.line) AS last_line";

export const CONVERSATION_STATUS = "CASE WHEN na.conversation_id IS NOT NULL THEN 'NEEDS_APPROVAL' "
  + "WHEN ac.conversation_id IS NOT NULL THEN 'RUNNING' "
  + "ELSE 'DONE' END AS status";

const QUEUE_POSITION = "qr.queue_position";

const CONVERSATION_LIST_SELECT = "SELECT c.id, c.revision, c.application_id, c.title, c.pinned, "
  + "c.created_at, c.updated_at, "
  + "c.posting_id, COALESCE(cu.display_name, '') AS display_name, "
  + "COALESCE(left(last_msg.text, 140), '') AS last_message_preview, "
  + CONVERSATION_STATUS + ", " + LAST_LINE + ", " + QUEUE_POSITION + " ";

const CONVERSATION_LIST_FROM = "FROM conversations c "
  + "LEFT JOIN users cu ON cu.id = c.user_id "
  + LAST_MSG_LATERAL
  + CONVERSATION_ENRICHMENT_JOINS;

/** Standalone list/get query with timestamps formatted for JSON. */
export function conversationRowSelect(ownerPcSql: string): string {
  return "WITH " + conversationListAuxCtes(ownerPcSql) + " "
    + "SELECT c.id, c.revision, c.application_id, c.title, c.pinned, "
    + tsText("c.created_at") + " AS created_at, " + tsText("c.updated_at") + " AS updated_at, "
    + "c.posting_id, COALESCE(cu.display_name, '') AS display_name, "
    + "COALESCE(left(last_msg.text, 140), '') AS last_message_preview, "
    + CONVERSATION_STATUS + ", " + LAST_LINE + ", qr.queue_position "
    + CONVERSATION_LIST_FROM;
}

export const LIST_SQL = AUTH_RATE_PREFIX
  + ", " + conversationListAuxCtesForLive()
  + ", page AS ("
  + CONVERSATION_LIST_SELECT
  + "FROM conversations c JOIN live ON live.id = c.user_id "
  + "LEFT JOIN users cu ON cu.id = c.user_id "
  + LAST_MSG_LATERAL
  + CONVERSATION_ENRICHMENT_JOINS
  + "WHERE EXISTS (SELECT 1 FROM bumped) AND c.archived = false "
  + "AND c.company_id IS NULL AND c.bot_id IS NULL "
  + "AND ($8::uuid IS NULL OR c.application_id = $8::uuid) "
  + "AND ($9::timestamptz IS NULL OR (c.updated_at, c.id) < ($9::timestamptz, $10::uuid)) "
  + String.raw`AND ($12::text IS NULL OR c.title ILIKE $12 ESCAPE '\' OR COALESCE(last_msg.text, '') ILIKE $12 ESCAPE '\') `
  + "ORDER BY c.updated_at DESC, c.id DESC LIMIT $11"
  + ") SELECT " + AUTH_COLUMNS + ", COALESCE((SELECT json_agg(json_build_object("
  + "'id', page.id, 'revision', page.revision, 'application_id', page.application_id, "
  + "'title', page.title, 'pinned', page.pinned, 'created_at', " + tsText("page.created_at") + ", "
  + "'updated_at', " + tsText("page.updated_at") + ", "
  + "'posting_id', page.posting_id, 'display_name', page.display_name, "
  + "'last_message_preview', page.last_message_preview, 'status', page.status, "
  + "'last_line', page.last_line, 'queue_position', page.queue_position"
  + ") ORDER BY page.updated_at DESC, page.id DESC) FROM page), '[]'::json) AS rows FROM auth";

/** A `page` CTE of messages as one JSON array column, newest first. */
export const MESSAGE_ROWS = "COALESCE((SELECT json_agg(json_build_object("
  + "'id', page.id, 'conversation_id', page.conversation_id, 'role', page.role, "
  + "'text', page.text, 'attachments', page.attachments, 'operation_id', page.operation_id, "
  + "'created_at', " + tsText("page.created_at")
  + ") ORDER BY page.created_at DESC, page.id DESC) FROM page), '[]'::json) AS rows";

export const MESSAGES_SQL = AUTH_RATE_PREFIX
  + ", found AS ("
  + "SELECT id, company_id FROM conversations WHERE id = $8::uuid AND ("
  + "(company_id IS NULL AND user_id = (SELECT id FROM live)) OR (company_id IS NOT NULL AND company_id = (SELECT company_id FROM auth))"
  + ")), page AS ("
  + "SELECT m.id, m.conversation_id, m.role, m.text, m.attachments, m.operation_id, m.created_at "
  + "FROM messages m JOIN found ON found.id = m.conversation_id "
  + "WHERE EXISTS (SELECT 1 FROM bumped) AND (m.user_id = (SELECT id FROM live) OR found.company_id IS NOT NULL) "
  + "AND ($9::timestamptz IS NULL OR (m.created_at, m.id) < ($9::timestamptz, $10::uuid)) "
  + "ORDER BY m.created_at DESC, m.id DESC LIMIT $11"
  + ") SELECT " + AUTH_COLUMNS + ", (SELECT id FROM found) AS conversation_id, "
  + MESSAGE_ROWS + " FROM auth";

export const STREAM_SQL = AUTH_RATE_PREFIX
  + ", found AS ("
  + "SELECT id, company_id FROM conversations WHERE id = $8::uuid AND ("
  + "(company_id IS NULL AND user_id = (SELECT id FROM live)) OR (company_id IS NOT NULL AND company_id = (SELECT company_id FROM auth))"
  + ")), job AS ("
  + "SELECT id FROM chat_jobs WHERE conversation_id = (SELECT id FROM found) "
  + "AND status IN ('PENDING', 'RUNNING') AND EXISTS (SELECT 1 FROM bumped) "
  + "AND (user_id = (SELECT id FROM live) OR (SELECT company_id FROM found) IS NOT NULL) "
  + "ORDER BY created_at DESC LIMIT 1"
  + ") SELECT " + AUTH_COLUMNS + ", (SELECT id FROM found) AS conversation_id, "
  + "(SELECT company_id FROM found) AS conversation_company_id, (SELECT id FROM job) AS job_id FROM auth";
