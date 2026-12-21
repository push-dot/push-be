/**
 * Sentry error reporting and Datadog log shipping for the core Worker.
 *
 * Every value is optional: with no SENTRY_DSN and no DD_API_KEY this module only
 * writes the structured JSON console line and sends nothing.
 */

import { captureException, captureMessage, withScope } from "@sentry/cloudflare";
import type { ErrorEvent } from "@sentry/cloudflare";

export type AppCrashEvent = {
  message: string;
  stack: string;
  breadcrumbs: Array<string>;
  tags: Record<string, string>;
  occurredAt: string;
  userId: string;
};

export interface ObservabilityEnv {
  APP_ENV?: string;
  SENTRY_DSN?: string;
  SENTRY_TRACES_SAMPLE_RATE?: string;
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
  sentryTracesSampleRate: number;
  ddApiKey: string;
  ddSite: string;
}

export type CaptureError = (error: unknown, tags: Record<string, string>) => void;

const DEFAULT_DD_SITE = "datadoghq.com";
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s:]+:[^@\s/]+@/gi;
const SECRET_ASSIGN = /(password|secret|token|api_key|database_url)=([^\s,;]+)/gi;

type ErrorDetail = { type: string; message: string; stack: string };

type LogFields = { [key: string]: string | number | ErrorDetail };

const text = (value: string | undefined): string => (value || "").trim();

export function observabilityConfig(env: ObservabilityEnv, service: string): ObservabilityConfig {
  const rate = Number.parseFloat(text(env.SENTRY_TRACES_SAMPLE_RATE));
  return {
    service,
    environment: text(env.SENTRY_ENVIRONMENT) || text(env.APP_ENV) || "production",
    release: text(env.SENTRY_RELEASE),
    sentryDsn: text(env.SENTRY_DSN),
    sentryTracesSampleRate: Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 1) : 0.1,
    ddApiKey: text(env.DD_API_KEY),
    ddSite: text(env.DD_SITE) || DEFAULT_DD_SITE,
  };
}

/** Options for Sentry.withSentry. Request bodies, cookies, headers and query strings stay out. */
export function sentryOptions(config: ObservabilityConfig) {
  return {
    dsn: config.sentryDsn || undefined,
    environment: config.environment,
    release: config.release || undefined,
    tracesSampleRate: config.sentryTracesSampleRate,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      urlQueryParams: false,
      httpBodies: [],
    },
    beforeSend(event: ErrorEvent): ErrorEvent {
      if (event.request) {
        delete event.request.headers;
        delete event.request.data;
        delete event.request.query_string;
      }
      return event;
    },
  };
}

/** Reports an exception: structured console log, Sentry capture, and a Datadog log when configured. */
export function reportError(
  error: unknown,
  config: ObservabilityConfig,
  request: Request,
  rid: string,
  opts: { capture?: CaptureError; waitUntil?: (promise: Promise<unknown>) => void } = {},
  traceId = "",
): void {
  const detail = errorDetail(error);
  const fields = {
    event: "request_error",
    service: config.service,
    env: config.environment,
    request_id: rid,
    method: request.method,
    path: pathOf(request),
    error: detail,
  };
  if (traceId) {Object.assign(fields, { trace_id: traceId });}
  console.error(JSON.stringify(fields));
  (opts.capture ?? captureToSentry)(error, { request_id: rid, service: config.service });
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
  traceId = "",
): void {
  const fields = {
    event: "http_request",
    service: config.service,
    env: config.environment,
    request_id: rid,
    method: request.method,
    path: pathOf(request),
    status: response.status,
    duration_ms: Date.now() - startedAt,
  };
  if (traceId) {Object.assign(fields, { trace_id: traceId });}
  console.info(JSON.stringify(fields));
  shipLogs(config, fields, waitUntil);
}

export function captureToSentry(error: unknown, tags: Record<string, string>): void {
  withScope((scope) => {
    for (const [key, value] of Object.entries(tags)) {scope.setTag(key, value);}
    captureException(error);
  });
}

export function captureAppCrash(report: AppCrashEvent): void {
  withScope((scope) => {
    scope.setTag("source", "app");
    for (const [key, value] of Object.entries(report.tags)) {scope.setTag(key, value);}
    scope.setUser({ id: report.userId });
    scope.setExtra("stack", report.stack);
    for (const breadcrumb of report.breadcrumbs) {scope.addBreadcrumb({ message: breadcrumb, category: "app" });}
    captureMessage(report.message, "error");
  });
}

export function redact(value: string): string {
  return value.replaceAll(SECRET_ASSIGN, "$1=***").replaceAll(URL_USERINFO, "$1");
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** Error text safe to log or store: a database error keeps only its SQLSTATE, constraint and table, never row values. */
export function errorForLog(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && SQLSTATE.test(error.code)) {
    const named: Array<string> = [];
    if ("constraint" in error && typeof error.constraint === "string") {named.push(`constraint=${error.constraint}`);}
    if ("table" in error && typeof error.table === "string") {named.push(`table=${error.table}`);}
    return ["database error " + error.code, ...named].join(" ");
  }
  return redact(error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function errorDetail(error: unknown): ErrorDetail {
  if (error instanceof Error) {
    return { type: error.name, message: redact(error.message), stack: redact(error.stack || "") };
  }
  return { type: typeof error, message: redact(String(error)), stack: "" };
}

function pathOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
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
  const body = JSON.stringify([{
    ...fields,
    ddsource: config.service,
    ddtags: `env:${config.environment}`,
  }]);
  const sending = fetch(`https://http-intake.logs.${config.ddSite}/api/v2/logs`, {
    method: "POST",
    headers: { "content-type": "application/json", "DD-API-KEY": config.ddApiKey },
    body,
  }).then(() => undefined, () => undefined);
  if (waitUntil) {waitUntil(sending);} else {void sending;}
}
