import { HttpError, data } from "../http.ts";
import { asJsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { switchedOff } from "../switches.ts";
import { requireJob } from "./notification-jobs.ts";

/** Daily cron entry: ask push-bot to tidy the memories of users who are due (O-45). */
export const runMemoryTidy = async (ctx: Ctx): Promise<Response> => {
  await requireJob(ctx);
  if (switchedOff(ctx.env, "MEMORY_TIDY_ENABLED")) {return data(200, { status: "off", users: 0 }, ctx.rid);}
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {throw new HttpError(503, "NOT_CONFIGURED", "ai origin is not configured");}
  const headers = new Headers({
    "content-type": "application/json",
    "x-push-internal": "1",
    "x-request-id": ctx.rid,
  });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  const res = await (ctx.deps.fetch ?? fetch)(origin + "/internal/memory/tidy", {
    method: "POST",
    headers,
    body: "{}",
  });
  const text = await res.text();
  const parsed: unknown = (() => {
    try { return text ? (JSON.parse(text) as unknown) : {}; } catch { return {}; }
  })();
  if (!res.ok) {throw new HttpError(502, "UPSTREAM", "memory tidy failed");}
  const body = asJsonObject(parsed);
  return data(200, "data" in body ? body.data : body, ctx.rid);
};

export const dispatchMemoryJobs = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/internal/memory-tidy/run" && ctx.request.method === "POST") {
    return runMemoryTidy(ctx);
  }
  return null;
};