import { errorResponse } from "../http.ts";
import type { FrontEnv } from "../types.ts";

const isBotClient = (request: Request): boolean =>
  request.headers.get("x-client-app")?.trim().toLowerCase() === "push-bot";

/** "1.4.0" -> [1, 4, 0]. Missing parts count as 0; anything else is null. */
export function parseVersion(text: string): Array<number> | null {
  const parts = text.trim().split(".");
  if (parts.length > 3) {return null;}
  const nums: Array<number> = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {return null;}
    nums.push(Number(part));
  }
  while (nums.length < 3) {nums.push(0);}
  return nums;
}

const compareVersions = (a: Array<number>, b: Array<number>): number => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {return a[i] - b[i];}
  }
  return 0;
};

/**
 * push-bot builds older than BOT_MIN_APP_VERSION get 426 before any auth or
 * route, so an outdated app is told to update even on unauthenticated calls.
 * The Push app sends no X-Client-App and is not checked. An empty or
 * unparseable minimum, or a missing/unparseable version header, passes.
 */
export function minVersionGate(request: Request, env: FrontEnv, path: string, rid: string): Response | null {
  if (!path.startsWith("/api/v1/") || !isBotClient(request)) {return null;}
  const raw = (env.BOT_MIN_APP_VERSION ?? "").trim();
  if (!raw) {return null;}
  const min = parseVersion(raw);
  if (!min) {return null;}
  const header = request.headers.get("x-client-version");
  if (!header) {return null;}
  const version = parseVersion(header);
  if (!version || compareVersions(version, min) >= 0) {return null;}
  const response = errorResponse(426, "UPGRADE_REQUIRED", "update the app", rid, { minVersion: raw });
  response.headers.set("X-Min-App-Version", raw);
  return response;
}