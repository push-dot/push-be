import { errorResponse } from "../http.ts";
import { requireUser } from "../middleware/auth.ts";
import type { Deps, FrontEnv } from "../types.ts";

const ADMITTED_SQL = "SELECT 1 FROM bot_access WHERE user_id = $1 AND status = 'ADMITTED'";

const isBotApi = (path: string): boolean => path === "/api/v1/bots" || path.startsWith("/api/v1/bots/");

const isBotClient = (request: Request): boolean =>
  request.headers.get("x-client-app")?.trim().toLowerCase() === "push-bot";

/**
 * push-bot sends X-Client-App: push-bot, and its /api/v1/bots calls need an admitted account. Core, the AI
 * service and this worker all answer some of those paths, so the check sits here, before any of them.
 * The Push app sends no such header and is not checked.
 */
export const botAccessGate = async (
  request: Request, env: FrontEnv, deps: Deps, path: string, rid: string,
  limits: { user: number; windowMs: number }, now: () => Date,
): Promise<Response | null> => {
  if (!isBotApi(path) || !isBotClient(request)) {return null;}
  const user = await requireUser(request, env, deps, rid, limits, now);
  if (user instanceof Response) {return user;}
  let rows;
  try {
    rows = await deps.query(ADMITTED_SQL, [user.id]);
  } catch {
    return errorResponse(500, "INTERNAL", "internal error", rid);
  }
  return rows.length ? null : errorResponse(403, "BOT_ACCESS_REQUIRED", "push-bot access is required", rid);
};
