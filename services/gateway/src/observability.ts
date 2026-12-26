/**
 * Sentry error reporting and Datadog log shipping for the gateway Worker.
 *
 * Every value is optional: with no SENTRY_DSN and no DD_API_KEY this module only
 * writes the structured JSON console line and sends nothing.
 */

import { captureException, withScope } from "@sentry/cloudflare";
import type { ErrorEvent, EventHint } from "@sentry/cloudflare";

import { codeOf, errorDetail, maskedJson, maskForLog, typeOf } from "./error-log.ts";
import type { ErrorDetail } from "./error-log.ts";

export interface ObservabilityEnv {
  APP_ENV?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  DD_API_KEY?: string;
  DD_SITE?: string;
}

export interface ObservabilityConfig {
  service: string;
  environment: string;
  release: string;
  sentryDsn: string;
  ddApiKey: string;
  ddSite: string;
}

export type CaptureError = (error: unknown, tags: Record<string, string>) => void;

const DEFAULT_DD_SITE = "datadoghq.com";
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s:]+:[^@\s/]+@/gi;
// Routes whose path carries a push, invite, reset or share token. The token must not reach a log, a trace or an error.
const SECRET_PATH = /(\/me\/devices\/(?!unregister\b)|\/auth\/email\/password-reset\/|\/companies\/invites\/|\/invite\/|\/(?:conversations|documents)\/shared\/)[^/?#\s"']+/g;
const SECRET_ASSIGN = /(password|secret|token|api_key|database_url)=([^\s,;]+)/gi;

type LogFields = { [key: string]: string | number | ErrorDetail };

const text = (value: string | undefined): string => (value || "").trim();

export function observabilityConfig(env: ObservabilityEnv, service: string): ObservabilityConfig {
  return {
    service,
    environment: text(env.SENTRY_ENVIRONMENT) || text(env.APP_ENV) || "production",
    release: text(env.SENTRY_RELEASE),
    sentryDsn: text(env.SENTRY_DSN),
    ddApiKey: text(env.DD_API_KEY),
    ddSite: text(env.DD_SITE) || DEFAULT_DD_SITE,
  };
}

/** Options for Sentry.withSentry: errors only. Without tracesSampleRate no span is made, not even for a caller that asks (0 would still follow it). Request bodies, cookies, headers and query strings stay out. */
export function sentryOptions(config: ObservabilityConfig) {
  return {
    dsn: config.sentryDsn || undefined,
    environment: config.environment,
    release: config.release || undefined,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      urlQueryParams: false,
      httpBodies: [],
    },
    beforeSend(event: ErrorEvent, hint?: EventHint): ErrorEvent {
      sentryValues(event, hint);
      if (event.request) {
        delete event.request.headers;
        delete event.request.data;
        delete event.request.query_string;
        if (event.request.url) {event.request.url = redact(event.request.url);}
      }
      if (event.transaction) {event.transaction = redact(event.transaction);}
      for (const crumb of event.breadcrumbs ?? []) {
        if (typeof crumb.data?.url === "string") {crumb.data.url = redact(crumb.data.url).split("?")[0];}
      }
      // The SDK's own notes are not sent and may not go through JSON.
      const { sdkProcessingMetadata: _kept, ...sent } = event;
      Object.assign(event, JSON.parse(maskedJson(JSON.stringify(sent))));
      return event;
    },
  };
}

/** Takes the text of errors out of a Sentry event. The event always goes out, with its types and frames. */
function sentryValues(event: ErrorEvent, hint?: EventHint): void {
  const codes = new Map<string, string>();
  let error = hint?.originalException;
  for (let depth = 0; depth < 5 && error instanceof Error; depth += 1) {
    if (!codes.has(typeOf(error))) {codes.set(typeOf(error), codeOf(error));}
    error = error.cause;
  }
  for (const value of event.exception?.values ?? []) {
    value.value = codes.get(value.type ?? "") ?? "";
    for (const frame of value.stacktrace?.frames ?? []) {delete frame.vars;}
  }
  // captureException of something that is no Error: Sentry makes the text of it, or its fields, the event.
  delete event.extra?.__serialized__;
  if (event.message && event.tags?.source !== "app") {event.message = "a value that is no Error was thrown";}
}

/** For an error a second way of reading made good: the request is answered and the first failure is still reported. */
export const reportRecovered = (
  error: unknown,
  env: ObservabilityEnv,
  request: Request,
  rid: string,
  deps: { capture?: CaptureError; waitUntil?: (promise: Promise<unknown>) => void },
): void => {
  reportError(error, observabilityConfig(env, "gateway"), request, rid,
    { capture: deps.capture, waitUntil: deps.waitUntil, context: { status: "200" } });
};

/** Reports an exception: structured console log, Sentry capture, and a Datadog log when configured. */
export function reportError(
  error: unknown,
  config: ObservabilityConfig,
  request: Request,
  rid: string,
  opts: { capture?: CaptureError; waitUntil?: (promise: Promise<unknown>) => void; context?: Record<string, string> } = {},
): void {
  const detail = errorDetail(error);
  const route = { method: request.method, path: pathOf(request), status: 500 };
  const fields = {
    event: "request_error",
    service: config.service,
    env: config.environment,
    request_id: rid,
    ...route,
    ...opts.context,
    error: detail,
  };
  console.error(JSON.stringify(fields));
  (opts.capture ?? captureToSentry)(error, { request_id: rid, service: config.service, method: route.method, path: route.path, status: String(route.status), ...opts.context });
  shipLogs(config, fields, opts.waitUntil);
}

/** One structured line per finished request, plus the same fields to Datadog when configured. */
export function logRequest(
  config: ObservabilityConfig,
  request: Request,
  response: Response,
  rid: string,
  startedAt: number,
  waitUntil?: (promise: Promise<unknown>) => void,
): void {
  const path = pathOf(request);
  const fields = {
    event: "http_request",
    service: config.service,
    env: config.environment,
    request_id: rid,
    method: request.method,
    path,
    status: response.status,
    duration_ms: Date.now() - startedAt,
  };
  if (response.status === 409 && path.startsWith("/api/v1/code/")) {
    Object.assign(fields, { expected_client_error: 1 });
  }
  console.info(JSON.stringify(fields));
  shipLogs(config, fields, waitUntil);
}

/** Tells the dispatcher about one 5xx answer; it alerts the operators when they pile up (services/ai queue/alerts.py). */
export const reportServerError = (
  env: { DISPATCH_ORIGIN?: string; DISPATCH_SECRET?: string },
  status: number,
  waitUntil?: (promise: Promise<unknown>) => void,
): void => {
  const origin = (env.DISPATCH_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (status < 500 || !origin || !env.DISPATCH_SECRET || !waitUntil) {return;}
  waitUntil(fetch(`${origin}/internal/server-error`, {
    method: "POST",
    headers: { "x-push-dispatch-secret": env.DISPATCH_SECRET },
    signal: AbortSignal.timeout(5000),
  }).catch((error: unknown) => { console.warn("server error report failed", error instanceof Error ? error.name : ""); }));
};

function captureToSentry(error: unknown, tags: Record<string, string>): void {
  withScope((scope) => {
    for (const [key, value] of Object.entries(tags)) {scope.setTag(key, value);}
    captureException(error);
  });
}

function redact(value: string): string {
  return maskForLog(value.replaceAll(SECRET_PATH, "$1***").replaceAll(SECRET_ASSIGN, "$1=***").replaceAll(URL_USERINFO, "$1"));
}

function pathOf(request: Request): string {
  try {
    return redact(new URL(request.url).pathname);
  } catch {
    return "";
  }
}

function shipLogs(
  config: ObservabilityConfig,
  fields: LogFields,
  waitUntil?: (promise: Promise<unknown>) => void,
): void {
  if (!config.ddApiKey) {return;}
  const body = maskedJson(JSON.stringify([{
    ...fields,
    ddsource: config.service,
    ddtags: `env:${config.environment}`,
  }]));
  const sending = fetch(`https://http-intake.logs.${config.ddSite}/api/v2/logs`, {
    method: "POST",
    headers: { "content-type": "application/json", "DD-API-KEY": config.ddApiKey },
    body,
  }).then(() => undefined, () => undefined);
  if (waitUntil) {waitUntil(sending);} else {void sending;}
}
