import type { Deps, FrontEnv } from "../types.ts";
import { clientIp, errorResponse, jsonResponse } from "../http.ts";
import { allowShared } from "../middleware/ratelimit.ts";

/** Unauthenticated liveness for `/health` and `/api/v1/health`. No database or rate limit. */
export function liveness(request: Request, env: FrontEnv, rid: string): Response {
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: { "x-request-id": rid } });
  }
  const version = (env.SENTRY_RELEASE || "").trim();
  const body = version
    ? ({ status: "ok", service: "gateway", version } as const)
    : ({ status: "ok", service: "gateway" } as const);
  return jsonResponse(200, body, rid);
}

export async function health(
  request: Request, deps: Deps, path: string, rid: string,
  limits: { user: number; public: number; windowMs: number }, now: () => Date,
): Promise<Response> {
  if (path === "/api/v1/healthz" && !await allowShared(
    deps, "ip", clientIp(request), limits.public, limits.windowMs, now(),
  )) {
    return errorResponse(429, "RATE_LIMITED", "too many requests", rid);
  }
  return jsonResponse(200, { data: { status: "ok" } }, rid);
}
