import type { Row } from "../db.ts";
import { one, query } from "../db.ts";
import { data, fieldError } from "../http.ts";
import { isJsonObject } from "../json.ts";
import { pageOf, ts } from "../page.ts";
import { decodeCursor, encodeCursor } from "../time.ts";
import type { Ctx } from "../types.ts";
import { VAULT_KINDS } from "../vault/guards.ts";
import { vaultFrame } from "./vault-requests.ts";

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

const SUGGESTION_ROWS = `SELECT id, bot_id, item_key, title, body, source_kind, source_id, created_at, updated_at
  FROM bot_suggestions WHERE user_id = $1 AND id = ANY($2::uuid[]) AND status = 'active'`;

const APPLICATION_ROWS = `SELECT id, company FROM applications WHERE user_id = $1 AND id = ANY($2::uuid[])`;

export type Lang = "ko" | "en";
type Title = { ko: string; en: string };

const CHECK_TITLES = new Map<string, Title>([
  ["evidence", { ko: "경력 자료 모으기", en: "Gather career records" }],
  ["analysis", { ko: "갭 분석하기", en: "Run a gap analysis" }],
  ["document_finalized", { ko: "지원 문서 확정하기", en: "Finalize application documents" }],
  ["applied", { ko: "지원하기", en: "Apply" }],
  ["interview_prep", { ko: "면접 준비하기", en: "Prepare for the interview" }],
]);

export const OPERATION_TITLES = new Map<string, Title>([
  ["EVIDENCE_IMPORT", { ko: "경력 자료 가져오기", en: "Import career records" }],
  ["JOB_ANALYSIS", { ko: "공고 분석하기", en: "Analyze a job posting" }],
  ["DOCUMENT_GENERATE", { ko: "지원 문서 만들기", en: "Write an application document" }],
  ["DOCUMENT_REVISE", { ko: "지원 문서 고치기", en: "Revise an application document" }],
  ["PROJECT_BLUEPRINTS", { ko: "프로젝트 설계안 만들기", en: "Draft project plans" }],
  ["PROJECT_VERIFY", { ko: "프로젝트 검증하기", en: "Verify a project" }],
  ["INTERVIEW_PREPARE", { ko: "면접 준비하기", en: "Prepare for an interview" }],
  ["RESUME_WORKFLOW", { ko: "이력서 만들기", en: "Build a resume" }],
  ["AI_GENERATE", { ko: "AI로 만들기", en: "Create with AI" }],
  ["CHAT_MESSAGE", { ko: "봇과 대화하기", en: "Chat with the bot" }],
  ["GOOGLE_SYNC", { ko: "Google 계정 동기화하기", en: "Sync your Google account" }],
  ["APPLICATION_SUBMIT", { ko: "지원서 제출하기", en: "Submit an application" }],
  ["BROWSER_HANDOVER", { ko: "브라우저에서 직접 진행하기", en: "Continue in the browser" }],
]);
const SUGGESTION_ACTION_LABELS = {
  done: { ko: "했어요", en: "Done" },
  dismiss: { ko: "관심 없어요", en: "Not interested" },
} as const;
const OPERATION_TITLE_FALLBACK: Title = { ko: "작업", en: "Task" };

export const langOf = (acceptLanguage: string | null, userLocale: string | null | undefined): Lang => {
  const first = (acceptLanguage ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (first.startsWith("en")) {return "en";}
  if (first.startsWith("ko")) {return "ko";}
  return (userLocale ?? "").toLowerCase().startsWith("en") ? "en" : "ko";
};

const UNCHECKED_CHECKS = `SELECT a.id, k.key, a.updated_at
  FROM applications a
  CROSS JOIN LATERAL (VALUES
    ('evidence', EXISTS (SELECT 1 FROM career_evidence e WHERE e.user_id = a.user_id AND NOT e.archived)),
    ('analysis', EXISTS (SELECT 1 FROM gap_analyses g WHERE g.user_id = a.user_id AND g.application_id = a.id)),
    ('document_finalized', EXISTS (SELECT 1 FROM documents d WHERE d.user_id = a.user_id AND d.application_id = a.id AND d.status = 'FINALIZED')),
    ('applied', a.applied_at IS NOT NULL OR a.stage IN ('APPLIED','SCREENING','INTERVIEW','OFFER')),
    ('interview_prep', EXISTS (SELECT 1 FROM interviews i WHERE i.user_id = a.user_id AND i.application_id = a.id))
  ) AS k(key, done)
  WHERE a.user_id = $1 AND a.stage NOT IN ('ACCEPTED','REJECTED','WITHDRAWN') AND NOT k.done`;

// $3 is the route's now. The key and source_id are free text: they compare as text. Only the posting part
// casts source_id, after a form check, so that it can use the primary key of job_postings.
const SUGGESTION_OPEN = `NOT COALESCE(
      (bot_suggestions.item_key ~ ':[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        AND right(bot_suggestions.item_key, 10) < to_char($3::timestamptz AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD'))
      OR (bot_suggestions.source_kind = 'calendar_event' AND NOT EXISTS (SELECT 1 FROM calendar_events e
        WHERE e.user_id = bot_suggestions.user_id AND e.id::text = bot_suggestions.source_id
          AND COALESCE(e.ends_at, e.starts_at) > $3::timestamptz))
      OR (bot_suggestions.source_kind = 'interview' AND (
        EXISTS (SELECT 1 FROM interviews i
          WHERE i.user_id = bot_suggestions.user_id AND i.id::text = bot_suggestions.source_id
            AND i.scheduled_at <= $3::timestamptz)
        OR EXISTS (SELECT 1 FROM calendar_events e
          WHERE e.user_id = bot_suggestions.user_id AND e.id::text = bot_suggestions.source_id
            AND COALESCE(e.ends_at, e.starts_at) <= $3::timestamptz)))
      OR (bot_suggestions.source_kind = 'posting' AND EXISTS (SELECT 1 FROM job_postings p
        WHERE p.id = CASE WHEN bot_suggestions.source_id ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
          THEN bot_suggestions.source_id::uuid END AND p.closed_at IS NOT NULL)),
    false)`;

const NEEDS_ME_PAGE = `SELECT source, id, at FROM (
    SELECT 'task' AS source, id::text AS id, updated_at AS at FROM bot_tasks
      WHERE user_id = $1 AND status IN ('open', 'waiting')
    UNION ALL
    SELECT 'operation', id::text, updated_at FROM operations
      WHERE user_id = $1 AND status = 'NEEDS_INPUT' AND type <> 'CHAT_MESSAGE'
    UNION ALL
    SELECT 'vault_request', id::text, created_at FROM approvals
      WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > $3::timestamptz)
    UNION ALL
    SELECT 'suggestion', id::text, updated_at FROM bot_suggestions
      WHERE user_id = $1 AND status = 'active' AND ${SUGGESTION_OPEN}
    UNION ALL
    SELECT 'application_check', id::text || ':' || key, updated_at FROM (${UNCHECKED_CHECKS}) AS checks
  ) AS items
  WHERE $4::timestamptz IS NULL OR (at, id COLLATE "C") < ($4::timestamptz, $5::text COLLATE "C")
  ORDER BY at DESC, id COLLATE "C" DESC LIMIT $6`;

const IN_PROGRESS_PAGE = `SELECT source, id, at FROM (
    SELECT 'operation' AS source, id, updated_at AS at FROM operations
      WHERE user_id = $1 AND status IN ('QUEUED', 'RUNNING') AND type <> 'CHAT_MESSAGE'
  ) AS items
  WHERE $2::timestamptz IS NULL OR (at, id) < ($2::timestamptz, $3::uuid)
  ORDER BY at DESC, id DESC LIMIT $4`;

const DONE_TODAY_PAGE = `SELECT source, id, at FROM (
    SELECT 'task' AS source, id, updated_at AS at FROM bot_tasks
      WHERE user_id = $1 AND status = 'done' AND updated_at >= $2::timestamptz AND updated_at < $3::timestamptz
    UNION ALL
    SELECT 'operation', id, updated_at FROM operations
      WHERE user_id = $1 AND status = 'SUCCEEDED' AND updated_at >= $2::timestamptz AND updated_at < $3::timestamptz
        AND type <> 'CHAT_MESSAGE'
  ) AS items
  WHERE $4::timestamptz IS NULL OR (at, id) < ($4::timestamptz, $5::uuid)
  ORDER BY at DESC, id DESC LIMIT $6`;

const COUNTS = `SELECT
    ((SELECT count(*) FROM bot_tasks WHERE user_id = $1 AND status IN ('open', 'waiting'))
     + (SELECT count(*) FROM operations WHERE user_id = $1 AND status = 'NEEDS_INPUT' AND type <> 'CHAT_MESSAGE')
     + (SELECT count(*) FROM approvals WHERE user_id = $1 AND kind = ANY($2::text[]) AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > $3::timestamptz))
     + (SELECT count(*) FROM (${UNCHECKED_CHECKS}) AS checks)
     + (SELECT count(*) FROM bot_suggestions WHERE user_id = $1 AND status = 'active' AND ${SUGGESTION_OPEN}))::int AS needs_me,
    (SELECT count(*) FROM operations WHERE user_id = $1 AND status IN ('QUEUED', 'RUNNING') AND type <> 'CHAT_MESSAGE')::int AS in_progress,
    ((SELECT count(*) FROM bot_tasks WHERE user_id = $1 AND status = 'done'
        AND updated_at >= $4::timestamptz AND updated_at < $5::timestamptz)
     + (SELECT count(*) FROM operations WHERE user_id = $1 AND status = 'SUCCEEDED'
        AND updated_at >= $4::timestamptz AND updated_at < $5::timestamptz AND type <> 'CHAT_MESSAGE'))::int AS done_today`;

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

const CHECK_CURSOR_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::([a-z_]+))?$/i;

const pageOfSection = (url: URL, section: Tab): ReturnType<typeof pageOf> => {
  if (section !== "needs_me") {return pageOf(url);}
  const raw = url.searchParams.get("limit");
  let limit = 50;
  if (raw) {
    if (!/^[1-9]\d*$/.test(raw)) {throw fieldError("limit", "must be a positive integer");}
    limit = Math.min(Number(raw), 100);
  }
  const encoded = url.searchParams.get("cursor");
  if (!encoded) {return { limit, cursor: null };}
  let cursor: { createdAt: string; id: string };
  try {
    cursor = decodeCursor(encoded);
  } catch {
    throw fieldError("cursor", "invalid cursor");
  }
  const match = CHECK_CURSOR_ID.exec(cursor.id);
  if (!match || (match[2] !== undefined && !CHECK_TITLES.has(match[2].toLowerCase()))) {
    throw fieldError("cursor", "invalid cursor");
  }
  return { limit, cursor: { createdAt: cursor.createdAt, id: cursor.id.toLowerCase() } };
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

const suggestionDto = (row: Row, lang: Lang) => {
  const id = String(row.id);
  return {
    id,
    itemKey: String(row.item_key),
    title: String(row.title),
    body: String(row.body ?? ""),
    botId: textOrNull(row.bot_id),
    sourceKind: textOrNull(row.source_kind),
    sourceId: textOrNull(row.source_id),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
    actions: [
      { id: "done", label: SUGGESTION_ACTION_LABELS.done[lang], method: "POST", path: `/api/v1/me/suggestions/${id}/done` },
      { id: "dismiss", label: SUGGESTION_ACTION_LABELS.dismiss[lang], method: "POST", path: `/api/v1/me/suggestions/${id}/dismiss` },
    ],
  };
};

const inputMessage = (row: Row): string | null => {
  const raw = row.input_request;
  return isJsonObject(raw) && typeof raw.message === "string" ? raw.message : null;
};

export const operationTitle = (row: Row, lang: Lang): string => {
  const entry = OPERATION_TITLES.get(String(row.type)) ?? OPERATION_TITLE_FALLBACK;
  if (String(row.status) !== "NEEDS_INPUT") {return entry[lang];}
  return inputMessage(row) ?? entry[lang];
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

const loadItems = async (ctx: Ctx, section: Section, keys: Array<Row>, lang: Lang): Promise<Array<object>> => {
  const idsOf = (source: string): Array<string> =>
    keys.flatMap((key) => (key.source === source ? [String(key.id)] : []));
  const applicationIds = keys.flatMap((key) => {
    if (key.source !== "application_check") {return [];}
    const id = String(key.id);
    const cut = id.indexOf(":");
    return cut < 0 ? [] : [id.slice(0, cut)];
  });
  const [tasks, operations, approvals, applications, suggestions] = await Promise.all([
    rowsFor(ctx, TASK_ROWS, idsOf("task")),
    rowsFor(ctx, OPERATION_ROWS, idsOf("operation")),
    rowsFor(ctx, VAULT_ROWS, idsOf("vault_request")),
    rowsFor(ctx, APPLICATION_ROWS, [...new Set(applicationIds)]),
    rowsFor(ctx, SUGGESTION_ROWS, idsOf("suggestion")),
  ]);
  const taskRows = byId(tasks);
  const operationRows = byId(operations);
  const approvalRows = byId(approvals);
  const applicationRows = byId(applications);
  const suggestionRows = byId(suggestions);
  return keys.flatMap((key): Array<object> => {
    const id = String(key.id);
    const at = ts(key.at);
    if (key.source === "task") {
      const row = taskRows.get(id);
      return row ? [{ source: "task", id, title: String(row.title), section, at, task: taskDto(row) }] : [];
    }
    if (key.source === "operation") {
      const row = operationRows.get(id);
      return row ? [{ source: "operation", id, title: operationTitle(row, lang), section, at, operation: operationDto(row) }] : [];
    }
    if (key.source === "suggestion") {
      const row = suggestionRows.get(id);
      return row ? [{ source: "suggestion", id, title: String(row.title), section, at, suggestion: suggestionDto(row, lang) }] : [];
    }
    if (key.source === "application_check") {
      const cut = id.indexOf(":");
      const applicationId = cut < 0 ? "" : id.slice(0, cut);
      const checkKey = cut < 0 ? "" : id.slice(cut + 1);
      const row = applicationRows.get(applicationId);
      const title = CHECK_TITLES.get(checkKey)?.[lang];
      return row && title !== undefined
        ? [{ source: "application_check", id, title, section, at, applicationId, company: String(row.company) }]
        : [];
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
  lang: Lang,
): Promise<{ items: Array<object>; nextCursor: string | null }> => {
  const { sql, params } = pageQuery(ctx, section, bounds, cursor, limit);
  const keys = (await query(ctx.deps.query, sql, params)).rows;
  const shown = keys.slice(0, limit);
  const last = shown.at(-1);
  return {
    items: await loadItems(ctx, section, shown, lang),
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
  const page = pageOfSection(ctx.url, tab);
  const limit = params.has("limit") ? page.limit : LIMIT_DEFAULT;
  const day = kstDayBounds(ctx.now);
  const lang = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  const bounds: Bounds = {
    now: ctx.now.toISOString(),
    start: day.start.toISOString(),
    end: day.end.toISOString(),
  };
  if (tab === "all") {
    const [counts, sections] = await Promise.all([
      countsOf(ctx, bounds),
      Promise.all(SECTIONS.map(async (section) => {
        const preview = await sectionPage(ctx, section, bounds, null, PREVIEW, lang);
        return { section, items: preview.items, nextCursor: null };
      })),
    ]);
    return data(200, { counts, sections }, ctx.rid);
  }
  const [counts, result] = await Promise.all([
    countsOf(ctx, bounds),
    sectionPage(ctx, tab, bounds, page.cursor, limit, lang),
  ]);
  return data(200, {
    counts,
    sections: [{ section: tab, items: result.items, nextCursor: result.nextCursor }],
  }, ctx.rid);
};

export const dispatchAgenda = async (ctx: Ctx, path: string): Promise<Response | null> =>
  path === "/api/v1/me/agenda" && ctx.request.method === "GET" ? listAgenda(ctx) : null;