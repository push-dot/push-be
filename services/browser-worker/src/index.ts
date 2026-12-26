/** Cloudflare Browser Run worker: the only entry point for browser sessions.
 *
 * Callers (core-api and the AI worker) sign requests with BROWSER_HMAC_SECRET. The Worker
 * verifies the signature and forwards to the user's BrowserSession Durable Object, which
 * serializes every action for that user.
 */

import { BrowserBudget } from "./budget.ts";
import { verifyBrowserRequest } from "./hmac.ts";
import { handleRender } from "./render.ts";
import { BrowserSession } from "./session.ts";
import type { BrowserEnv } from "./types.ts";
import { ignored } from "./ignored.ts";
import { maskLogs } from "./error-log.ts";

export { BrowserBudget, BrowserSession };

maskLogs();

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

export async function handleWorker(
  request: Request,
  env: BrowserEnv,
  nowMs: () => number = () => Date.now(),
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/api/v1/healthz")) {
    return json({ status: "ok" });
  }
  const render = request.method === "POST" && url.pathname === "/render";
  if (!render && !url.pathname.startsWith("/session/")) {
    return json({ error: { code: "NOT_FOUND", message: "not found" } }, 404);
  }
  const secret = (env.BROWSER_HMAC_SECRET || "").trim();
  const verified = await verifyBrowserRequest(request, secret, nowMs());
  if (verified instanceof Response) {return verified;}
  if (render) {return handleRender(verified.rawBody, env, { userId: verified.userId });}
  if (env.BROWSER_SITE_ACTIONS_ENABLED !== "true") {
    return json({ error: { code: "FEATURE_DISABLED", message: "site actions are off" } }, 403);
  }
  if (!env.BROWSER_SESSIONS) {
    return json({ error: { code: "NOT_CONFIGURED", message: "browser sessions are not configured" } }, 500);
  }
  const stub = env.BROWSER_SESSIONS.getByName(verified.userId);
  const headers = new Headers(request.headers);
  headers.set("x-push-browser-user", verified.userId);
  return stub.fetch(new Request(request, { headers }));
}

export default {
  fetch(request: Request, env: BrowserEnv, ctx: { waitUntil: (work: Promise<unknown>) => void }): Promise<Response> {
    const answer = handleWorker(request, env);
    // A caller that hangs up must not leave the browser open or its time uncharged.
    ctx.waitUntil(answer.catch(() => ignored("the runtime gets the rejection through the returned answer")));
    return answer;
  },
};

export type { BrowserEnv };