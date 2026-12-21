import type { Row } from "../db.ts";
import { one, query } from "../db.ts";
import { data, fieldError } from "../http.ts";
import { isJsonObject } from "../json.ts";
import { pageOf, ts } from "../page.ts";
import { encodeCursor } from "../time.ts";
import type { Ctx } from "../types.ts";
import { VAULT_KINDS } from "../vault/guards.ts";
import { vaultFrame } from "./vault.ts";

const SECTIONS = ["needs_me", "in_progress", "done_today"] as const;
type Section = (typeof SECTIONS)[number];
type Tab = "all" | Section;
type Bounds = { now: string; start: string; end: string };
type Cursor = { createdAt: string; id: string } | null;

const PREVIEW = 5;
const LIMIT_DEFAULT = 20;
const KST_OFFSET_MS = 9 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

const OUTCOMES = new Map([
  ["SUCCEEDED", "succeeded"],
  ["NEEDS_INPUT", "interrupted"],
  ["CANCELLED", "cancelled"],
  ["FAILED", "failed"],
]);

const TASK_ROWS = `SELECT id, title, status, revision, bot_id, conversation_id, application_id,
    due_at, waiting_since, created_at, updated_at
  FROM bot_tasks WHERE user_id = $1 AND id = ANY($2::uuid[])`;

const OPERATION_ROWS = `SELECT id, type, application_id, status, progress, result, error,
    input_request, created_at, updated_at
  FROM operations WHERE user_id = $1 AND id = ANY($2::uuid[])`;

const VAULT_ROWS = `SELECT id, kind, expires_at, tool_args, created_at
  FROM approvals WHERE user_id = $1 AND id = ANY($2::uuid[])`;

const NEEDS_ME_PAGE = `SELECT source, id, at FROM (
    SELECT 'task' AS source, id, updated_at AS at FROM bot_tasks
      WHERE user_id = $1 AND status IN ('open', 'waiting')
    UNION ALL
    SELECT 'operation', id, updated_at FROM operations
      WHERE user_id = $1 AND status = 'NEEDS_INPUT'
    UNION ALL
    SELECT 'vault_request', id, created_at FROM approvals
      WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > $3::timestamptz)
  ) AS items
  WHERE $4::timestamptz IS NULL OR (at, id) < ($4::timestamptz, $5::uuid)
  ORDER BY at DESC, id DESC LIMIT $6`;

const IN_PROGRESS_PAGE = `SELECT source, id, at FROM (
    SELECT 'operation' AS source, id, updated_at AS at FROM operations
      WHERE user_id = $1 AND status IN ('QUEUED', 'RUNNING')
  ) AS items
  WHERE $2::timestamptz IS NULL OR (at, id) < ($2::timestamptz, $3::uuid)
  ORDER BY at DESC, id DESC LIMIT $4`;

const DONE_TODAY_PAGE = `SELECT source, id, at FROM (
    SELECT 'task' AS source, id, updated_at AS at FROM bot_tasks
      WHERE user_id = $1 AND status = 'done' AND updated_at >= $2::timestamptz AND updated_at < $3::timestamptz
    UNION ALL
    SELECT 'operation', id, updated_at FROM operations
      WHERE user_id = $1 AND status = 'SUCCEEDED' AND updated_at >= $2::timestamptz AND updated_at < $3::timestamptz
  ) AS items
  WHERE $4::timestamptz IS NULL OR (at, id) < ($4::timestamptz, $5::uuid)
  ORDER BY at DESC, id DESC LIMIT $6`;

const COUNTS = `SELECT
    ((SELECT count(*) FROM bot_tasks WHERE user_id = $1 AND status IN ('open', 'waiting'))
     + (SELECT count(*) FROM operations WHERE user_id = $1 AND status = 'NEEDS_INPUT')
     + (SELECT count(*) FROM approvals WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > $3::timestamptz)))::int AS needs_me,
    (SELECT count(*) FROM operations WHERE user_id = $1 AND status IN ('QUEUED', 'RUNNING'))::int AS in_progress,
    ((SELECT count(*) FROM bot_tasks WHERE user_id = $1 AND status = 'done'
        AND updated_at >= $4::timestamptz AND updated_at < $5::timestamptz)
     + (SELECT count(*) FROM operations WHERE user_id = $1 AND status = 'SUCCEEDED'
        AND updated_at >= $4::timestamptz AND updated_at < $5::timestamptz))::int AS done_today`;

export const kstDayBounds = (now: Date) => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  const startMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS;
  return { start: new Date(startMs), end: new Date(startMs + DAY_MS) };
};

const isSection = (value: string): value is Section => (SECTIONS as ReadonlyArray<string>).includes(value);

const tabOf = (raw: string): Tab => {
  if (raw === "all") {return "all";}
  if (isSection(raw)) {return raw;}
  throw fieldError("tab", `must be all or one of ${SECTIONS.join(", ")}`);
};

const textOrNull = (value: unknown): string | null =>
  (value === null || value === undefined ? null : String(value));

const taskDto = (row: Row) => ({
  id: String(row.id),
  title: String(row.title),
  status: String(row.status),
  revision: Number(row.revision),
  botId: textOrNull(row.bot_id),
  conversationId: textOrNull(row.conversation_id),
  applicationId: textOrNull(row.application_id),
  dueAt: ts(row.due_at),
  waitingSince: ts(row.waiting_since),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});

const inputMessage = (row: Row): string | null => {
  const raw = row.input_request;
  return isJsonObject(raw) && typeof raw.message === "string" ? raw.message : null;
};

const operationTitle = (row: Row): string => {
  const type = String(row.type);
  if (String(row.status) !== "NEEDS_INPUT") {return type;}
  return inputMessage(row) ?? type;
};

const operationDto = (row: Row) => {
  const status = String(row.status);
  const outcome = OUTCOMES.get(status) ?? null;
  const updatedAt = ts(row.updated_at);
  return {
    id: String(row.id),
    type: String(row.type),
    applicationId: textOrNull(row.application_id),
    status,
    progress: row.progress === null || row.progress === undefined ? null : Number(row.progress),
    result: row.result ?? null,
    error: row.error ?? null,
    inputRequest: row.input_request ?? null,
    outcome,
    endedAt: outcome === null ? null : updatedAt,
    createdAt: ts(row.created_at),
    updatedAt,
  };
};

const rowsFor = async (ctx: Ctx, sql: string, ids: Array<string>): Promise<Array<Row>> => {
  if (ids.length === 0) {return [];}
  return (await query(ctx.deps.query, sql, [ctx.user.id, ids])).rows;
};

const byId = (rows: Array<Row>): Map<string, Row> => new Map(rows.map((row) => [String(row.id), row]));

const loadItems = async (ctx: Ctx, section: Section, keys: Array<Row>): Promise<Array<object>> => {
  const idsOf = (source: string): Array<string> =>
    keys.flatMap((key) => (key.source === source ? [String(key.id)] : []));
  const [tasks, operations, approvals] = await Promise.all([
    rowsFor(ctx, TASK_ROWS, idsOf("task")),
    rowsFor(ctx, OPERATION_ROWS, idsOf("operation")),
    rowsFor(ctx, VAULT_ROWS, idsOf("vault_request")),
  ]);
  const taskRows = byId(tasks);
  const operationRows = byId(operations);
  const approvalRows = byId(approvals);
  return keys.flatMap((key): Array<object> => {
    const id = String(key.id);
    const at = ts(key.at);
    if (key.source === "task") {
      const row = taskRows.get(id);
      return row ? [{ source: "task", id, title: String(row.title), section, at, task: taskDto(row) }] : [];
    }
    if (key.source === "operation") {
      const row = operationRows.get(id);
      return row ? [{ source: "operation", id, title: operationTitle(row), section, at, operation: operationDto(row) }] : [];
    }
    const row = approvalRows.get(id);
    if (!row) {return [];}
    const frame = vaultFrame(row);
    return [{
      source: "vault_request",
      id,
      title: String(frame.label ?? ""),
      section,
      at,
      expiresAt: ts(row.expires_at),
      frame,
    }];
  });
};

const pageQuery = (
  ctx: Ctx,
  section: Section,
  bounds: Bounds,
  cursor: Cursor,
  limit: number,
) => {
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  if (section === "needs_me") {
    return {
      sql: NEEDS_ME_PAGE,
      params: [ctx.user.id, VAULT_KINDS, bounds.now, cursorAt, cursorId, limit + 1],
    };
  }
  if (section === "in_progress") {
    return { sql: IN_PROGRESS_PAGE, params: [ctx.user.id, cursorAt, cursorId, limit + 1] };
  }
  return {
    sql: DONE_TODAY_PAGE,
    params: [ctx.user.id, bounds.start, bounds.end, cursorAt, cursorId, limit + 1],
  };
};

const sectionPage = async (
  ctx: Ctx,
  section: Section,
  bounds: Bounds,
  cursor: Cursor,
  limit: number,
): Promise<{ items: Array<object>; nextCursor: string | null }> => {
  const { sql, params } = pageQuery(ctx, section, bounds, cursor, limit);
  const keys = (await query(ctx.deps.query, sql, params)).rows;
  const shown = keys.slice(0, limit);
  const last = shown.at(-1);
  return {
    items: await loadItems(ctx, section, shown),
    nextCursor: keys.length > limit && last ? encodeCursor(last.at, String(last.id)) : null,
  };
};

const countsOf = async (ctx: Ctx, bounds: Bounds) => {
  const row = await one(ctx.deps.query, COUNTS, [ctx.user.id, VAULT_KINDS, bounds.now, bounds.start, bounds.end]);
  return {
    needsMe: Number(row?.needs_me ?? 0),
    inProgress: Number(row?.in_progress ?? 0),
    doneToday: Number(row?.done_today ?? 0),
  };
};

const listAgenda = async (ctx: Ctx): Promise<Response> => {
  const params = ctx.url.searchParams;
  const tab = tabOf(params.get("tab") ?? "all");
  const page = pageOf(ctx.url);
  const limit = params.has("limit") ? page.limit : LIMIT_DEFAULT;
  const day = kstDayBounds(ctx.now);
  const bounds: Bounds = {
    now: ctx.now.toISOString(),
    start: day.start.toISOString(),
    end: day.end.toISOString(),
  };
  if (tab === "all") {
    const [counts, sections] = await Promise.all([
      countsOf(ctx, bounds),
      Promise.all(SECTIONS.map(async (section) => {
        const preview = await sectionPage(ctx, section, bounds, null, PREVIEW);
        return { section, items: preview.items, nextCursor: null };
      })),
    ]);
    return data(200, { counts, sections }, ctx.rid);
  }
  const [counts, result] = await Promise.all([
    countsOf(ctx, bounds),
    sectionPage(ctx, tab, bounds, page.cursor, limit),
  ]);
  return data(200, {
    counts,
    sections: [{ section: tab, items: result.items, nextCursor: result.nextCursor }],
  }, ctx.rid);
};

export const dispatchAgenda = async (ctx: Ctx, path: string): Promise<Response | null> =>
  path === "/api/v1/me/agenda" && ctx.request.method === "GET" ? listAgenda(ctx) : null;