import { recordAuditEvent } from "../audit.ts";
import { one, query } from "../db.ts";
import { HttpError, data, requireUuid } from "../http.ts";
import type { Ctx } from "../types.ts";
import { recordCheckFeedback } from "./check-feedback.ts";
import { auditDelete } from "./routine-shared.ts";

export const setSuggestionStatus = async (
  ctx: Ctx,
  rawId: string,
  status: "dismissed" | "done",
): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  const row = await one(ctx.deps.query,
    `UPDATE bot_suggestions SET status = $3, updated_at = $4
     WHERE id = $1 AND user_id = $2 RETURNING item_key`,
    [id, ctx.user.id, status, ctx.now.toISOString()]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (status === "dismissed") {
    await recordCheckFeedback(ctx.deps.query, {
      userId: ctx.user.id,
      itemKey: String(row.item_key),
      action: "hide",
      now: ctx.now,
    });
  }
  await recordAuditEvent(ctx.deps.query, {
    eventCode: `bot.suggestion.${status}`,
    trigger: "user",
    step: "setSuggestionStatus",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: id,
    args: { status },
  });
  return data(200, { id, status }, ctx.rid);
};

/** The row and the answers to it go. Its key alone stays hidden for 30 days, as after a dismiss, so that the bot does not write it again. */
export const deleteSuggestion = async (ctx: Ctx, rawId: string): Promise<Response> => {
  const id = requireUuid(rawId, "id");
  await (ctx.deps.transaction ?? ((work) => work(ctx.deps.query)))(async (q) => {
    const row = await one(q, "DELETE FROM bot_suggestions WHERE id = $1 AND user_id = $2 RETURNING item_key", [id, ctx.user.id]);
    if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
    await query(q, "DELETE FROM suggestion_outcomes WHERE user_id = $1 AND item_key = $2", [ctx.user.id, row.item_key]);
    await recordCheckFeedback(q, { userId: ctx.user.id, itemKey: String(row.item_key), action: "hide", now: ctx.now });
  });
  await auditDelete(ctx, "bot.suggestion.deleted", "deleteSuggestion", id);
  return data(200, { deleted: true }, ctx.rid);
};
