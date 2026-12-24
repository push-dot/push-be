import { one, query } from "../db.ts";
import { HttpError, noContent, requireUuid } from "../http.ts";
import type { Ctx } from "../types.ts";

// A run whose worker died leaves the session "running"; after this long without a write it counts as ended.
const RUN_ENDED_AFTER = "1 hour";
const BUSY = `(s.status = 'running' AND s.updated_at > now() - interval '${RUN_ENDED_AFTER}'
  OR EXISTS (SELECT 1 FROM code_run_credits r WHERE r.session_id = s.id AND r.status = 'RESERVED' AND r.ended_at IS NULL AND r.created_at > now() - interval '${RUN_ENDED_AFTER}'))`;
const FIND = `SELECT s.id, ${BUSY} AS busy FROM code.code_sessions s WHERE s.id = $1 AND s.owner_user_id = $2`;
// The files go first: their session_id would only be emptied. Triggers queue the stored bytes for deletion.
const DELETE = `WITH gone AS (DELETE FROM code.code_attachments WHERE session_id = $1 AND owner_user_id = $2)
  DELETE FROM code.code_sessions s WHERE s.id = $1 AND s.owner_user_id = $2 AND NOT ${BUSY} RETURNING s.id`;

/**
 * Core and not code-api: a user must be able to delete old sessions while Code is off and after leaving the PRO plan.
 * What the runs cost stays in ai_usage without any text.
 */
const deleteCodeSession = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const found = await one(ctx.deps.query, FIND, [id, ctx.user.id]);
  if (!found) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (found.busy === true || (await query(ctx.deps.query, DELETE, [id, ctx.user.id])).rows.length === 0) {
    throw new HttpError(409, "SESSION_BUSY", "a run is active, stop it first");
  }
  return noContent(ctx.rid);
};

export const dispatchCodeSessions = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const one_ = path.match(/^\/api\/v1\/code\/sessions\/([^/]+)$/);
  return one_ && ctx.request.method === "DELETE" ? deleteCodeSession(ctx, one_[1]) : null;
};
