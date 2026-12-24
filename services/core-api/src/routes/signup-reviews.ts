import { recordAuditEvent } from "../audit.ts";
import { one } from "../db.ts";
import { HttpError, data, parseUuid } from "../http.ts";
import type { Ctx } from "../types.ts";
import { requireJob } from "./notification-jobs.ts";

const CLEAR_PATH = /^\/api\/v1\/internal\/signup-reviews\/([^/]+)\/clear$/;

export const dispatchSignupReviews = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const match = ctx.request.method === "POST" ? CLEAR_PATH.exec(path) : null;
  if (!match) {return null;}
  await requireJob(ctx);
  const id = parseUuid(match[1]);
  if (!id) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  const row = await one(ctx.deps.query,
    "UPDATE signup_reviews SET status = 'CLEARED', decided_at = $2 WHERE id = $1 RETURNING id",
    [id, ctx.now.toISOString()]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "signup.review_cleared",
    trigger: "check",
    step: "clear_signup_review",
    actor: { kind: "check" },
    targetId: id,
    args: { reviewId: id },
  });
  return data(200, { id, status: "CLEARED" }, ctx.rid);
};