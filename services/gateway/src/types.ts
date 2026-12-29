/**
 * Shared gateway types. Route modules and middleware import these so the
 * worker entry, the rate limiter, and the handlers do not depend on each other.
 */

/** A value JSON.parse returns and a json/jsonb column decodes to. */
export type Json = string | number | boolean | null | Array<Json> | JsonObject;

export interface JsonObject {
  [key: string]: Json;
}

/** A column value as the Neon driver decodes it. */
export type DbValue = Json | Date | Uint8Array;

export type Row = Record<string, DbValue>;

export interface Query {
  (text: string, params: Array<unknown>): Promise<Array<Row>>;
}

export interface FrontEnv {
  DATABASE_URL?: string;
  CORE?: { fetch(input: Request): Promise<Response> };
  APP_ENV?: string;
  /** Comma list of exact web origins that get CORS headers besides the built-in ones. */
  EXTRA_WEB_ORIGINS?: string;
  /** Minimum push-bot app version, e.g. "1.4.0". Empty or unparseable leaves the gate off. */
  BOT_MIN_APP_VERSION?: string;
  // Optional observability. Empty leaves Sentry and Datadog off.
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  DD_API_KEY?: string;
  DD_SITE?: string;
  /** The VPS dispatcher that alerts the operators about 5xx answers. Empty sends nothing. */
  DISPATCH_ORIGIN?: string;
  DISPATCH_SECRET?: string;
  /** Test server only. The key staging-front sends; with it the gateway takes the caller's address from that front. */
  ENTRANCE_KEY?: string;
  DEV_AUTH_TOKEN?: string;
  DEV_USER_ID?: string;
  MANAGED_AI?: string;
  SSE_MAX_POLLS?: string;
  MODEL_CACHE_TTL?: string;
  JOB_SITES_CACHE_TTL?: string;
  /** HTTPS origin of push-bot on the VPS. AI routes return 500 when this is empty. */
  AI_ORIGIN?: string;
  /** HTTPS origin of push-agent on the VPS. A company conversation's AI routes go here; empty sends them to AI_ORIGIN. */
  AGENT_ORIGIN?: string;
  /** Shared secret sent as x-push-ai-secret to AI_ORIGIN and AGENT_ORIGIN. */
  AI_SHARED_SECRET?: string;
  /** AI worker act-as HMAC key (same value as core). Signed requests keep their act-as headers to core. */
  INTERNAL_API_SECRET?: string;
  /** code-api service binding. Preferred over CODE_ORIGIN. */
  CODE?: { fetch(input: Request): Promise<Response> };
  /** HTTPS origin of code-api when the service binding is unset. */
  CODE_ORIGIN?: string;
  /** Shared HMAC secret. The code-api worker rejects unsigned requests. */
  CODE_HMAC_SECRET?: string;
  /** Comma list. When set, a signed internal call must also come from one of these CF-Connecting-IP values. */
  INTERNAL_ALLOWED_IPS?: string;
}

export interface Deps {
  query: Query;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  limits?: { user: number; public: number; windowMs: number };
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Shared per-user concurrency slots. Undefined in local dev, which falls back to isolate memory. */
  slots?: {
    acquire(scope: string, holder: string, cap: number, ttlMs: number): Promise<boolean>;
    renew(scope: string, holder: string, ttlMs: number): Promise<void>;
    release(scope: string, holder: string): Promise<void>;
  };
  fetch?: typeof fetch;
  /** Sentry exception capture. Injected so tests can observe it; the Worker entry supplies the real one. */
  capture?: (error: unknown, tags: Record<string, string>) => void;
  /** The request id the Worker entry logs. Unset in tests, which then get one from the request. */
  rid?: string;
}

export interface User {
  id: string;
  displayName: string;
  locale: string;
  createdAt: string;
  accountType: "PERSONAL" | "EMPLOYER";
  companyId: string | null;
  companyRole: string | null;
  email: string;
  provider: string;
  plan: string;
}
