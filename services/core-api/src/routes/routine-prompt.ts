import { query } from "../db.ts";
import type { Row } from "../db.ts";
import type { Ctx } from "../types.ts";
import { clockIn, dayStart, SEOUL } from "../zone.ts";
import { KST_OFFSET_MS, DAY_MS } from "./routine-shared.ts";
import type { RoutineKind } from "./routine-shared.ts";
import { companyStays } from "./recruiting-shared.ts";

const MAX_CANDIDATES = 20;

const escape = (value: string): string => value
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const lineOf = (row: Row): string => String(row.title ?? "").trim();

const CANDIDATES = `SELECT item_key, title, source_kind, source_id FROM (
    SELECT 'deadline:' || p.id || ':' || p.deadline AS item_key, p.title AS title,
           'posting' AS source_kind, p.id::text AS source_id, p.deadline::timestamptz AS at
    FROM job_postings p
    WHERE p.closed_at IS NULL AND ${companyStays("p.company_id")} AND p.deadline = $2::date
      AND (EXISTS (SELECT 1 FROM bookmarks b WHERE b.posting_id = p.id AND b.user_id = $1)
        OR EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id
                   WHERE j.source_posting_id = p.id AND a.user_id = $1
                     AND a.stage IN ('DISCOVERED', 'PREPARING', 'READY')))
    UNION ALL
    SELECT 'interview:' || e.id || ':' || $6::date,
           e.title, 'calendar_event', e.id::text, e.starts_at
    FROM calendar_events e
    WHERE e.user_id = $1 AND e.type = 'INTERVIEW'
      AND e.starts_at >= $3::timestamptz AND e.starts_at < $4::timestamptz
      AND connection_consented(e.user_id, e.source)
    UNION ALL
    SELECT 'task:' || t.id, t.title, 'bot_task', t.id::text, t.waiting_since
    FROM bot_tasks t
    WHERE t.user_id = $1 AND t.status = 'waiting' AND t.waiting_since IS NOT NULL
  ) candidates
  WHERE NOT EXISTS (SELECT 1 FROM check_feedback f
                    WHERE f.user_id = $1 AND f.item_key = candidates.item_key
                      AND f.expires_at > $5::timestamptz)
    AND NOT EXISTS (SELECT 1 FROM bot_suggestions s
                    WHERE s.user_id = $1 AND s.item_key = candidates.item_key
                      AND s.status = 'active')
  ORDER BY at ASC
  LIMIT ${MAX_CANDIDATES}`;

const RECENT = `SELECT kind, item_key, title, action, at FROM (
    SELECT 'feedback' AS kind, item_key, '' AS title, action, created_at AS at
    FROM check_feedback WHERE user_id = $1 AND created_at >= $2
    UNION ALL
    SELECT 'suggestion', item_key, title, status, updated_at
    FROM bot_suggestions
    WHERE user_id = $1 AND status IN ('dismissed', 'done') AND updated_at >= $2
    UNION ALL
    SELECT 'task', id::text, title, status, updated_at
    FROM bot_tasks
    WHERE user_id = $1 AND status IN ('done', 'canceled') AND updated_at >= $2
  ) recent
  ORDER BY at DESC
  LIMIT 30`;

type Candidate = { itemKey: string; title: string; sourceKind: string; sourceId: string };

export const candidatesFor = async (ctx: Ctx, userId: string, now: Date, zone = SEOUL): Promise<Array<Candidate>> => {
  const kst = new Date(now.getTime() + KST_OFFSET_MS);
  const day = kst.toISOString().slice(0, 10);
  const deadlineDay = new Date(Date.parse(`${day}T00:00:00Z`) + 3 * DAY_MS).toISOString().slice(0, 10);
  const tomorrow = dayStart(now, zone, 1);
  const dayAfter = dayStart(now, zone, 2);
  const rows = await query(ctx.deps.query, CANDIDATES, [
    userId, deadlineDay, tomorrow.toISOString(), dayAfter.toISOString(), now.toISOString(),
    clockIn(tomorrow, zone).toISOString().slice(0, 10),
  ]);
  return rows.rows.map((row) => ({
    itemKey: String(row.item_key), title: lineOf(row),
    sourceKind: String(row.source_kind), sourceId: String(row.source_id),
  }));
};

export const recentLines = async (ctx: Ctx, userId: string, now: Date): Promise<Array<string>> => {
  const since = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const rows = await query(ctx.deps.query, RECENT, [userId, since]);
  return rows.rows.map((row) =>
    `- ${String(row.kind)} · ${String(row.action)} · ${lineOf(row) || String(row.item_key)}`);
};

export const routinePrompt = (
  kind: RoutineKind,
  candidates: ReadonlyArray<Candidate>,
  recent: ReadonlyArray<string>,
): string => {
  const candidateLines = candidates.map((c) =>
    `- [${c.itemKey}] ${c.title} (source_id=${c.sourceKind}:${c.sourceId})`);
  const recentBlock = recent.length ? recent.join("\n") : "- 없음";
  return [
    "정해진 점검 시간이에요. 아래 데이터에 있는 후보와 최근 7일 기록만 근거로 판단해요.",
    "지금 사용자에게 도움이 되는 후보만 suggest 도구로 제안해요.",
    "제안은 며칠 동안 목록에 남아요. 날짜는 '12월 24일 오전 10시'처럼 쓰고, 오늘, 내일, 며칠 남았다는 말은 쓰지 않아요.",
    "사용자가 직접 확인해야 할 일이 있으면 offer_check 도구로 선택 카드를 만들어요.",
    "제안할 게 없으면 아무 도구도 부르지 말고 짧게 끝내요. 추측하거나 새 사실을 만들지 않아요.",
    "이 안내는 사용자에게 보이지 않아요. 그대로 인용하지 마요.",
    "",
    `<data source="${kind}_candidates">`,
    escape(candidateLines.join("\n") || "- 없음"),
    "</data>",
    "",
    '<data source="recent_7_days">',
    escape(recentBlock),
    "</data>",
  ].join("\n");
};
