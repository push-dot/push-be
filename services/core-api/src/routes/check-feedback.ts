import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { data, fieldError } from "../http.ts";
import type { Ctx } from "../types.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { readObject, textOf } from "./recruiting-shared.ts";

const ACTIONS = new Set(["hide", "not_useful"]);
const OUTCOMES = new Set(["accepted", "started", "dismissed"]);
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SUMMARY_RANGE_MS = 366 * DAY_MS;

type Outcome = "accepted" | "started" | "dismissed";
type OutcomeCounts = { accepted: number; started: number; dismissed: number };

/** Totals and the top 100 item keys in one round trip; the caller adds the user and the window. */
export const SUGGESTION_OUTCOME_SUMMARY_SQL = `WITH scoped AS (
    SELECT item_key, outcome
    FROM suggestion_outcomes
    WHERE user_id = $1 AND created_at >= $2 AND created_at <= $3
),
per_item AS (
    SELECT item_key,
           (count(*) FILTER (WHERE outcome = 'accepted'))::int AS accepted,
           (count(*) FILTER (WHERE outcome = 'started'))::int AS started,
           (count(*) FILTER (WHERE outcome = 'dismissed'))::int AS dismissed,
           count(*)::int AS total
    FROM scoped
    GROUP BY item_key
),
top_items AS (
    SELECT item_key, accepted, started, dismissed, total
    FROM per_item
    ORDER BY total DESC, item_key ASC
    LIMIT 100
),
totals AS (
    SELECT (count(*) FILTER (WHERE outcome = 'accepted'))::int AS accepted,
           (count(*) FILTER (WHERE outcome = 'started'))::int AS started,
           (count(*) FILTER (WHERE outcome = 'dismissed'))::int AS dismissed
    FROM scoped
)
SELECT 'totals' AS section, NULL::text AS item_key, accepted, started, dismissed, NULL::int AS total
FROM totals
UNION ALL
SELECT 'item' AS section, item_key, accepted, started, dismissed, total
FROM top_items
ORDER BY section DESC, total DESC NULLS LAST, item_key ASC`;

/** Drop this into a suggestion query: $1 user, $2 candidate item key, $3 now. */
export const CHECK_FEEDBACK_ACTIVE =
  "NOT EXISTS (SELECT 1 FROM check_feedback f WHERE f.user_id = $1 " +
  "AND f.item_key = $2 AND f.expires_at > $3)";

export type CheckFeedbackInput = {
  userId: string;
  itemKey: string;
  action: string;
  now?: Date;
  days?: number;
};

/** Hide/not-useful feedback is a row, not prose memory (E-17). */
export const recordCheckFeedback = async (q: Query, input: CheckFeedbackInput): Promise<Date> => {
  const now = input.now ?? new Date();
  const days = input.days ?? 30;
  const expires = new Date(now.getTime() + days * DAY_MS);
  await query(q, `INSERT INTO check_feedback (user_id, item_key, action, created_at, expires_at)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (user_id, item_key, action) DO UPDATE
      SET created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`, [
    input.userId, input.itemKey, input.action, now.toISOString(), expires.toISOString(),
  ]);
  return expires;
};

export const isSuppressed = async (
  q: Query,
  userId: string,
  itemKey: string,
  now: Date = new Date(),
): Promise<boolean> => {
  const row = await one(
    q,
    "SELECT 1 AS hit FROM check_feedback WHERE user_id = $1 AND item_key = $2 AND expires_at > $3 LIMIT 1",
    [userId, itemKey, now.toISOString()],
  );
  return row !== null;
};

export const dispatchCheckFeedback = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path !== "/api/v1/me/check-feedback" || ctx.request.method !== "POST") {return null;}
  const body = await readObject(ctx.request);
  forbidExtra(body, ["itemKey", "action"]);
  const itemKey = textOf(body.itemKey, "itemKey", 1, 200);
  const action = typeof body.action === "string" ? body.action : "";
  if (!ACTIONS.has(action)) {throw fieldError("action", "must be hide or not_useful");}
  const expiresAt = await recordCheckFeedback(ctx.deps.query, {
    userId: ctx.user.id,
    itemKey,
    action,
    now: ctx.now,
  });
  return data(200, { itemKey, action, expiresAt: expiresAt.toISOString() }, ctx.rid);
};

const isOutcome = (value: unknown): value is Outcome => typeof value === "string" && OUTCOMES.has(value);

const outcomeOf = (value: unknown): Outcome => {
  if (!isOutcome(value)) {throw fieldError("outcome", "must be accepted, started or dismissed");}
  return value;
};

/** One row per Idempotency-Key: a retry answers 200 and never rewrites the first outcome. */
const recordSuggestionOutcome = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  forbidExtra(body, ["itemKey", "outcome"]);
  const itemKey = textOf(body.itemKey, "itemKey", 1, 200);
  const outcome = outcomeOf(body.outcome);
  const key = (ctx.request.headers.get("idempotency-key") ?? "").trim();
  if (!key || key.length > 200) {throw fieldError("idempotencyKey", "is required, at most 200 characters");}
  const inserted = await one(ctx.deps.query,
    `INSERT INTO suggestion_outcomes (user_id, item_key, outcome, idempotency_key)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, idempotency_key) DO NOTHING
     RETURNING item_key, outcome`, [ctx.user.id, itemKey, outcome, key]);
  if (inserted) {return data(201, { itemKey, outcome }, ctx.rid);}
  // A retry answers with what the first call stored, even if its body differs.
  const first = await one(ctx.deps.query,
    "SELECT item_key, outcome FROM suggestion_outcomes WHERE user_id = $1 AND idempotency_key = $2",
    [ctx.user.id, key]);
  return data(200, { itemKey: String(first?.item_key ?? itemKey), outcome: String(first?.outcome ?? outcome) }, ctx.rid);
};

const countsOf = (row: Row): OutcomeCounts => ({
  accepted: Number(row.accepted),
  started: Number(row.started),
  dismissed: Number(row.dismissed),
});

const suggestionOutcomeSummary = async (ctx: Ctx): Promise<Response> => {
  const fromRaw = ctx.url.searchParams.get("from");
  const toRaw = ctx.url.searchParams.get("to");
  if (!fromRaw) {throw fieldError("from", "from and to are required");}
  if (!toRaw) {throw fieldError("to", "from and to are required");}
  const fromMs = Date.parse(fromRaw);
  if (Number.isNaN(fromMs)) {throw fieldError("from", "must be RFC3339");}
  const toMs = Date.parse(toRaw);
  if (Number.isNaN(toMs)) {throw fieldError("to", "must be RFC3339");}
  if (toMs <= fromMs) {throw fieldError("to", "must be after from");}
  if (toMs - fromMs > MAX_SUMMARY_RANGE_MS) {throw fieldError("to", "range must be at most 366 days");}
  const result = await query(ctx.deps.query, SUGGESTION_OUTCOME_SUMMARY_SQL, [
    ctx.user.id, new Date(fromMs).toISOString(), new Date(toMs).toISOString(),
  ]);
  const totals: OutcomeCounts = { accepted: 0, started: 0, dismissed: 0 };
  const items: Array<{ itemKey: string } & OutcomeCounts> = [];
  for (const row of result.rows) {
    if (row.section === "totals") {
      Object.assign(totals, countsOf(row));
      continue;
    }
    items.push({ itemKey: String(row.item_key), ...countsOf(row) });
  }
  return data(200, { totals, items }, ctx.rid);
};

export const dispatchSuggestionOutcomes = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/me/suggestion-outcomes" && ctx.request.method === "POST") {
    return recordSuggestionOutcome(ctx);
  }
  if (path === "/api/v1/me/suggestion-outcomes/summary" && ctx.request.method === "GET") {
    return suggestionOutcomeSummary(ctx);
  }
  return null;
};