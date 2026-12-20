import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { data, fieldError } from "../http.ts";
import type { Ctx } from "../types.ts";
import { forbidExtra } from "./conversations.ts";
import { readObject, textOf } from "./recruiting-shared.ts";

const ACTIONS = new Set(["hide", "not_useful"]);
const DAY_MS = 24 * 60 * 60 * 1000;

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