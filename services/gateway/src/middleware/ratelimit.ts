/**
 * Shared Neon rate-limit lease. One module owns the isolate maps so a
 * grant, a spend, and a waitUntil return see the same numbers.
 */

import { createIsolateCache } from "./cache.ts";
import type { Deps } from "../types.ts";

type Row = Awaited<ReturnType<Deps["query"]>>[number];

const missingCompanyTable = (err: unknown): boolean => {
  const fields = typeof err === "object" && err !== null ? err : {};
  const code = "code" in fields && typeof fields.code === "string" ? fields.code : "";
  const message = "message" in fields && typeof fields.message === "string" ? fields.message : "";
  const text = `${code} ${message} ${String(err)}`;
  return code === "42P01" || code === "42703" || /42P01|42703|relation .* does not exist|column .* does not exist/i.test(text);
};

export const queryToleratingCompany = async (run: Deps["query"], sql: string, params: Array<unknown>): Promise<Array<Row>> => {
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

const hits = new Map<string, Array<number>>();
// Buckets this isolate has seen filled. Further requests are rejected
// here and do not write Neon.
export const remoteHits = new Map<string, number>();
// Hits already added to the shared counter and not yet handed to a request.
// One number per token and minute. Concurrent grants add to it; they do not
// replace it. A request takes its unit out before it awaits, so a timer
// cannot give that unit back.
interface Lease {
  remaining: number;
  size: number;
  expiresAt: number;
  spent: boolean;
  bucket: string;
  // Debounce token. An older timer sees a newer value and leaves the pool
  // untouched. The newest timer releases whatever `remaining` is then.
  timer: number;
  // Counter and read cap after the latest grant.
  hits: number;
  cap: number;
}
export const leases = new Map<string, Lease>();

// Open SSE streams are counted per user across isolates in concurrency_slots
// (openSharedStream). This isolate map is only the no-DB fallback for local
// dev and tests.
export const MAX_STREAMS = 3;
const STREAM_TTL_MS = 60_000;
const streams = new Map<string, number>();
export const openStream = (key: string): (() => void) | null => {
  const open = streams.get(key) ?? 0;
  if (open >= MAX_STREAMS) {return null;}
  streams.set(key, open + 1);
  let released = false;
  return () => {
    if (released) {return;}
    released = true;
    const left = (streams.get(key) ?? 1) - 1;
    if (left > 0) {streams.set(key, left);}
    else {streams.delete(key);}
  };
};

export interface SharedStream {
  release: () => void;
  renew: () => Promise<void>;
}

export async function openSharedStream(
  deps: Deps, key: string,
): Promise<SharedStream | null | "unavailable"> {
  const slots = deps.slots;
  if (!slots) {
    const release = openStream(key);
    return release ? { release, renew: async () => {} } : null;
  }
  const scope = `sse:${key}`;
  const holder = crypto.randomUUID();
  try {
    if (!await slots.acquire(scope, holder, MAX_STREAMS, STREAM_TTL_MS)) {return null;}
  } catch {
    return "unavailable";
  }
  let released = false;
  return {
    release: () => {
      if (released) {return;}
      released = true;
      const pending = slots.release(scope, holder).catch(() => {});
      if (deps.waitUntil) {deps.waitUntil(pending);}
    },
    renew: async () => {
      try { await slots.renew(scope, holder, STREAM_TTL_MS); }
      catch { /* the row expires on its own */ }
    },
  };
}
export const isolate = createIsolateCache();

// A cold isolate claims 1. The batch doubles only after that grant is used
// up before it expires, and never past this cap. A wide lease stranded hits
// on isolates that never saw another request.
const MAX_LEASE = 8;
const LEASE_TTL_MS = 5000;
// Short enough that Workers still runs it after the response. A 5s timer
// never landed, so the row kept the unused hits.
const RELEASE_DELAY_MS = 250;

// Reads stop this far under the shared cap so a burst of GETs leaves room
// for Python writes on the same `user:{id}:{minute}` row.
export function readCap(limit: number): number {
  if (limit < 10) {return limit;}
  return limit - Math.floor(limit / 10);
}
// The update runs only while the row is still under the limit, so a 429
// does not keep incrementing the counter. An empty RETURNING means full.
const RATE_SQL = "INSERT INTO rate_limits (bucket, hits, expires_at) "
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
export const AUTH_SQL = "SELECT u.id, u.display_name, u.locale, "
  + tsText("u.created_at") + " AS created_at, "
  + tsText("t.expires_at") + " AS expires_at, "
  + "u.is_employer, u.email, u.provider, u.plan, m.company_id, m.role AS company_role "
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
  + "u.is_employer, u.email, u.provider, u.plan, m.company_id, m.role AS company_role "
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
  + "auth.is_employer, auth.email, auth.provider, auth.plan, auth.company_id, auth.company_role, "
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

export const QUEUE_POSITION = "qr.queue_position";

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
  + "(SELECT id FROM job) AS job_id FROM auth";

export function resetLimits(): void {
  hits.clear();
  remoteHits.clear();
  leases.clear();
  streams.clear();
  isolate.reset();
}

const RELEASE_SQL = "UPDATE rate_limits SET hits = GREATEST(0, hits - $2::int) "
  + "WHERE bucket = $1 AND $2::int > 0 RETURNING hits";

async function releaseLease(deps: Deps, lease: Lease): Promise<void> {
  if (lease.remaining <= 0) {return;}
  const amount = lease.remaining;
  lease.remaining = 0;
  lease.spent = false;
  try {
    await deps.query(RELEASE_SQL, [lease.bucket, amount]);
  } catch {
    return;
  }
}

// Give unused hits back when the minute rolls or this isolate handles
// another request after the lease TTL. The waitUntil timer covers isolates
// that never see that next request.
export async function releaseExpired(deps: Deps, nowMs: number, exceptKey = ""): Promise<void> {
  const currentWindow = exceptKey.includes(":") ? exceptKey.slice(exceptKey.lastIndexOf(":") + 1) : "";
  const due: Array<[string, Lease]> = [];
  for (const [key, lease] of leases) {
    if (key === exceptKey) {continue;}
    const window = key.slice(key.lastIndexOf(":") + 1);
    const minuteRolled = currentWindow !== "" && window !== currentWindow;
    if (lease.remaining > 0 && (minuteRolled || nowMs >= lease.expiresAt)) {due.push([key, lease]);}
  }
  // releaseLease takes the hits out before it awaits, so the map entries can
  // go now. Other tokens' leftovers must not add serial Neon round trips to
  // this request: they run together, after the response when possible.
  const returns = due.map(([key, lease]) => {
    const pending = releaseLease(deps, lease);
    leases.delete(key);
    remoteHits.delete(key);
    return pending;
  });
  if (!returns.length) {return;}
  const all = Promise.all(returns);
  if (deps.waitUntil) {deps.waitUntil(all);}
  else {await all;}
}

function nearCap(lease: Lease): boolean {
  const room = lease.cap - lease.hits;
  return lease.hits >= lease.cap - Math.floor(lease.cap / 8)
    || room < Math.max(lease.size, 1) * 16;
}

// A lone unused hit is not worth a Neon update while most of the cap is
// still free. Anything larger, and any leftover once the counter has
// climbed, still goes back.
function worthReturning(lease: Lease): boolean {
  if (lease.remaining <= 0) {return false;}
  if (lease.remaining <= 1 && lease.hits < Math.floor(lease.cap / 4)) {return false;}
  return true;
}

function releaseDelayMs(lease: Lease): number {
  const mostlyUnused = lease.remaining >= lease.size - 1 || lease.remaining * 2 >= lease.size;
  if (mostlyUnused && nearCap(lease)) {return 0;}
  return RELEASE_DELAY_MS;
}

// One timer per key. Whichever waitUntil fires last subtracts the whole
// unused pool, after taking it out of the local number so a second timer
// cannot subtract it again. The bucket is `user:{id}:{minute}`.
function armRelease(deps: Deps, cacheKey: string): void {
  if (!deps.waitUntil) {return;}
  const lease = leases.get(cacheKey);
  if (!lease || !worthReturning(lease)) {return;}
  const epoch = ++lease.timer;
  const delay = releaseDelayMs(lease);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  deps.waitUntil((async () => {
    await sleep(delay);
    const current = leases.get(cacheKey);
    if (!current || current.timer !== epoch || !worthReturning(current)) {return;}
    await releaseLease(deps, current);
    if (leases.get(cacheKey) === current && current.remaining <= 0) {
      leases.delete(cacheKey);
      remoteHits.delete(cacheKey);
    }
  })());
}
export function allow(key: string, limit: number, windowMs: number, nowMs: number): boolean {
  const list = hits.get(key) ?? [];
  const cutoff = nowMs - windowMs;
  const kept = list.filter((t) => t > cutoff);
  if (kept.length >= limit) {
    hits.set(key, kept);
    return false;
  }
  kept.push(nowMs);
  if (hits.size > 10_000) {
    for (const [name, times] of hits) {
      if (!times.some((t) => t > cutoff)) {hits.delete(name);}
    }
  }
  hits.set(key, kept);
  return true;
}

function rememberHits(bucket: string, row: Row | undefined, limit: number): void {
  if (!row || (row.hits === null || row.hits === undefined) || row.hits === "") {
    remoteHits.set(bucket, limit);
    return;
  }
  remoteHits.set(bucket, Number(row.hits));
}

export async function allowShared(
  deps: Deps, kind: string, key: string, limit: number, windowMs: number, now: Date,
): Promise<boolean> {
  const window = Math.floor(now.getTime() / 1000 / 60);
  const bucket = `${kind}:${key || "unknown"}:${window}`;
  const known = remoteHits.get(bucket);
  if (known !== undefined && known >= limit) {return false;}
  try {
    const rows = await deps.query(RATE_SQL, [bucket, window * 60 + 120, limit]);
    const row = rows[0];
    if (!row || (row.hits === null || row.hits === undefined) || row.hits === "") {
      remoteHits.set(bucket, limit);
      return false;
    }
    const n = Number(row.hits);
    remoteHits.set(bucket, n);
    return n <= limit;
  } catch {
    // Missing table or a Neon blip: count in this isolate and try the
    // shared counter again on the next request.
  }
  return allow(bucket, limit, windowMs, now.getTime());
}
export async function clearLease(deps: Deps, hash: string): Promise<void> {
  const prefix = `user:${hash}:`;
  const owned: Array<[string, Lease]> = [];
  for (const [key, lease] of leases) {
    if (key.startsWith(prefix)) {owned.push([key, lease]);}
  }
  for (const [key, lease] of owned) {
    await releaseLease(deps, lease);
    leases.delete(key);
    remoteHits.delete(key);
  }
}
export function windowOf(moment: Date): number {
  return Math.floor(moment.getTime() / 1000 / 60);
}

export function rateParams(hash: string, moment: Date, limit: number, batch: number, release: number): Array<unknown> {
  const window = windowOf(moment);
  const size = Math.max(1, Math.min(MAX_LEASE, batch));
  return [
    hash, String(window), window * 60 + 120, readCap(limit), moment.getTime() / 1000,
    size, Math.max(0, release),
  ];
}
export function acceptGrant(
  cacheKey: string, row: Row, limit: number, nowMs: number, bucket: string, deps: Deps,
): boolean {
  rememberHits(cacheKey, row, limit);
  const hitsValue = row.hits;
  if ((hitsValue === null || hitsValue === undefined) || hitsValue === "" || Number(hitsValue) > limit) {
    leases.delete(cacheKey);
    return false;
  }
  const granted = Object.hasOwn(row, "granted")
    ? Number(row.granted)
    : 1;
  if (!Number.isFinite(granted) || granted <= 0) {
    remoteHits.set(cacheKey, limit);
    leases.delete(cacheKey);
    return false;
  }
  const left = Math.max(0, granted - 1);
  const prev = leases.get(cacheKey);
  const remaining = (prev?.remaining ?? 0) + left;
  const lease: Lease = {
    remaining,
    size: granted,
    expiresAt: nowMs + LEASE_TTL_MS,
    spent: remaining === 0,
    bucket,
    timer: prev?.timer ?? 0,
    hits: Number(hitsValue),
    cap: limit,
  };
  leases.set(cacheKey, lease);
  if (remaining > 0) {armRelease(deps, cacheKey);}
  if (Number(hitsValue) >= limit && remaining <= 0) {remoteHits.set(cacheKey, limit);}
  return true;
}

export function spendLease(cacheKey: string, nowMs: number, deps: Deps): void {
  const lease = leases.get(cacheKey);
  if (!lease || lease.remaining <= 0) {return;}
  lease.remaining -= 1;
  lease.expiresAt = nowMs + LEASE_TTL_MS;
  if (lease.remaining === 0) {
    lease.spent = true;
    return;
  }
  armRelease(deps, cacheKey);
}
export function nextBatch(lease: Lease | undefined, nowMs: number, release: number): number {
  if (!lease || release > 0) {return 1;}
  if (lease.spent && lease.remaining <= 0 && nowMs < lease.expiresAt) {
    return Math.min(MAX_LEASE, Math.max(1, lease.size) * 2);
  }
  return 1;
}
