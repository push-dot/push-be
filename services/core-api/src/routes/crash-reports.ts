import { placesOf } from "../error-log.ts";
import { codePoints, data, fieldError, rateLimited } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { captureAppCrash } from "../observability.ts";
import type { AppCrashEvent } from "../observability.ts";
import { scrubPii } from "../pii.ts";
import { allow } from "../ratelimit.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

const PATH = "/api/v1/me/crash-reports";
const MAX_PER_HOUR = 20;
const HOUR_MINUTES = 60;
const STACK_MAX_BYTES = 65_536;
const BREADCRUMBS_MAX = 50;
const BREADCRUMB_MAX_CHARS = 500;

// The text after the type can hold what the user typed.
const CRASH_TYPE = /^[A-Za-z_$][\w$]{0,56}(?:Error|Exception)\b/;

const requiredText = (body: JsonObject, field: string, max: number): string => {
  const value = body[field];
  if (typeof value !== "string") {throw fieldError(field, "must be a string");}
  const size = codePoints(value);
  if (size < 1 || size > max) {throw fieldError(field, `must be 1-${max} characters`);}
  return value;
};

const createCrashReport = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const appVersion = requiredText(body, "appVersion", 32);
  const build = requiredText(body, "build", 32);
  if (body.platform !== "ios" && body.platform !== "android") {
    throw fieldError("platform", 'must be "ios" or "android"');
  }
  const osVersion = requiredText(body, "osVersion", 64);
  const message = requiredText(body, "message", 2000);
  let stack = "";
  if (body.stack !== undefined) {
    if (typeof body.stack !== "string") {throw fieldError("stack", "must be a string");}
    if (new TextEncoder().encode(body.stack).length > STACK_MAX_BYTES) {
      throw fieldError("stack", `must be at most ${STACK_MAX_BYTES} bytes`);
    }
    stack = body.stack;
  }
  const breadcrumbs: Array<string> = [];
  if (body.breadcrumbs !== undefined) {
    if (!Array.isArray(body.breadcrumbs)) {throw fieldError("breadcrumbs", "must be an array of strings");}
    if (body.breadcrumbs.length > BREADCRUMBS_MAX) {
      throw fieldError("breadcrumbs", `must have at most ${BREADCRUMBS_MAX} items`);
    }
    for (const crumb of body.breadcrumbs) {
      if (typeof crumb !== "string") {throw fieldError("breadcrumbs", "must contain only strings");}
      if (codePoints(crumb) > BREADCRUMB_MAX_CHARS) {
        throw fieldError("breadcrumbs", `each breadcrumb must be at most ${BREADCRUMB_MAX_CHARS} characters`);
      }
      breadcrumbs.push(crumb);
    }
  }
  const occurredAt = body.occurredAt;
  if (typeof occurredAt !== "string" || Number.isNaN(Date.parse(occurredAt))) {
    throw fieldError("occurredAt", "must be an ISO date-time");
  }
  if (!(await allow(ctx.deps.query, "crash-report", ctx.user.id, MAX_PER_HOUR, ctx.now.getTime(), 1, HOUR_MINUTES))) {
    throw rateLimited(ctx.now.getTime(), "too many crash reports", { reason: "TOO_MANY_REPORTS", maxPerHour: MAX_PER_HOUR }, HOUR_MINUTES);
  }
  const event: AppCrashEvent = {
    message: CRASH_TYPE.exec(message)?.[0] ?? "app crash",
    stack: placesOf(stack, message).join("\n"),
    breadcrumbs: breadcrumbs.map((crumb) => scrubPii(crumb)),
    tags: {
      appVersion: scrubPii(appVersion),
      build: scrubPii(build),
      platform: body.platform,
      osVersion: scrubPii(osVersion),
    },
    occurredAt,
  };
  (ctx.deps.crash ?? captureAppCrash)(event);
  console.info(JSON.stringify({ event: "app_crash_report", platform: body.platform, appVersion: event.tags.appVersion }));
  return data(202, { accepted: true }, ctx.rid);
};

export const dispatchCrashReports = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === PATH && ctx.request.method === "POST") {return createCrashReport(ctx);}
  return null;
};