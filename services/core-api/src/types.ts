import type { StoreReceipts } from "./billing/stores.ts";
import type { Query, QueryResult, Transaction } from "./db.ts";
import type { FilesBucket } from "./files.ts";
import type { Mailer } from "./mail/mailer.ts";
import type { AppCrashEvent } from "./observability.ts";
import type { ReadCache } from "./read-cache.ts";
import type { Claim } from "./sign-in-repeat.ts";
import type { SmsSender } from "./sms/sender.ts";

export interface CoreEnv {
  DATABASE_URL?: string;
  /** HTTPS origin of push-bot. The postgres chat wake returns 500 when this is empty. */
  AI_ORIGIN?: string;
  /** HTTPS origin of push-agent. The postgres chat wake of a company conversation goes here; empty falls back to AI_ORIGIN. */
  AGENT_ORIGIN?: string;
  /** postgres keeps the chat_jobs insert. redis uses enqueueJob. */
  QUEUE_BACKEND?: string;
  DISPATCH_ORIGIN?: string;
  DISPATCH_SECRET?: string;
  /** Same value as the VPS AI_SHARED_SECRET. Sent on the wake request. */
  AI_SHARED_SECRET?: string;
  APP_ENV?: string;
  /** "true" on staging only: mails to made-up addresses and codes to made-up phone numbers are kept in test_mails, and made-up business numbers skip the NTS check (mail/test-mail.ts). */
  TEST_MAIL_KEEP?: string;
  // Optional observability. Empty leaves Sentry and Datadog off.
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
  DD_API_KEY?: string;
  DD_SITE?: string;
  PAYMENTS_ENABLED?: string;
  /** "on": pictures are taken (uploads/images and the sign-in photo). Anything else refuses them. */
  PICTURE_UPLOADS?: string;
  /** A Korean day, YYYY-MM-DD. From that day a picture is read before it is stored. Empty or not a date: not read. */
  PICTURE_READER_FROM?: string;
  DEV_AUTH_TOKEN?: string;
  DEV_USER_ID?: string;
  MANAGED_AI?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  /** Wraps each user's vault data key. Separate from TOKEN_ENCRYPTION_KEY. Empty: the vault routes answer 503. */
  VAULT_MASTER_KEY?: string;
  /** K-28: KEK version of VAULT_MASTER_KEY (default 1) and the one previous key for rotation. */
  VAULT_KEK_VERSION?: string;
  VAULT_MASTER_KEY_PREVIOUS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_GMAIL_BETA_ENABLED?: string;
  /** Calendar/Drive/Notion/GitHub read tools stay off until their OAuth apps exist. */
  GOOGLE_CALENDAR_ENABLED?: string;
  GOOGLE_CALENDAR_WATCH_ENABLED?: string;
  /** Only to override: without it the channel posts to the origin of the Google callback. */
  GOOGLE_CALENDAR_WEBHOOK_URL?: string;
  GOOGLE_DRIVE_ENABLED?: string;
  /** Korean date (YYYY-MM-DD) terms 1.4 is published on; it takes effect 30 days later. Unset: not published. */
  TERMS_1_4_PUBLISHED_ON?: string;
  TERMS_1_5_PUBLISHED_ON?: string;
  /** Origin of the legal pages. Only staging sets it, to read drafts. Unset: the public site. */
  LEGAL_SITE?: string;
  NOTION_ENABLED?: string;
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  GITHUB_READ_ENABLED?: string;
  /** F-36 inbound email: Email Routing target domain, worker shared secret, and the on switch. */
  INBOUND_EMAIL_DOMAIN?: string;
  INBOUND_EMAIL_MAILBOX?: string;
  EMAIL_INBOUND_SECRET?: string;
  EMAIL_INBOUND_ENABLED?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_WEBHOOK_SECRET?: string;
  /** OpenRouter provisioning key. Empty leaves the credit path unconfigured (503). */
  OPENROUTER_PROVISIONING_KEY?: string;
  OPENROUTER_API_ORIGIN?: string;
  APPLE_TEAM_ID?: string;
  APPLE_KEY_ID?: string;
  APPLE_CLIENT_ID?: string;
  APPLE_PRIVATE_KEY?: string;
  /** "true" keeps the token of a web Apple sign-in, to end the permission when the account is purged. */
  APPLE_TOKEN_KEEP?: string;
  TOSS_SECRET_KEY?: string;
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  /** O-149: provider/routine failures go here, never to the user's thread. */
  ALERT_EMAIL_TO?: string;
  EXPO_ACCESS_TOKEN?: string;
  INTERNAL_JOB_TOKEN?: string;
  INTERNAL_API_SECRET?: string;
  /** R2 bucket push-files: user file bytes (sources, application files). Unbound: new uploads keep bytes in Postgres. */
  FILES?: FilesBucket;
  /** R2 bucket push-images: uploaded images (avatars, logos, posting and post images). Unbound: new images keep bytes in Postgres. */
  IMAGES?: FilesBucket;
  /** Locked copies of the database access record (access-log.ts). Without it nothing is copied. */
  ACCESS_LOG?: FilesBucket;
  /** Days the access records stay, in the database and in the bucket. */
  ACCESS_LOG_DAYS?: string;
  /** "1": the daily sweep queues unreferenced R2 objects for purge. Unset: it only logs them. */
  STORAGE_SWEEP_QUEUE?: string;
  /** code-api service binding. Preferred over CODE_ORIGIN. */
  CODE?: { fetch(input: Request): Promise<Response> };
  /** HTTPS origin of code-api when the service binding is unset. */
  CODE_ORIGIN?: string;
  /** Shared HMAC secret for POST /internal/code/sessions. */
  CODE_HMAC_SECRET?: string;
  CODE_ENABLED?: string;
  /** "true" turns the feature on outside development (switches.ts). */
  BOT_CHECKS_ENABLED?: string;
  MEMORY_TIDY_ENABLED?: string;
  /** "true": the Bot and Code send the user to the posting page instead of applying (apply-consent.ts). */
  APPLY_ON_WEB_ONLY?: string;
  /** "true": an application without companyConsent is refused. */
  APPLY_CONSENT_REQUIRED?: string;
  /** "true": only the 2.0 memory agreement counts. The AI service has the same setting. */
  MEMORY_CONSENT_2_REQUIRED?: string;
  COMPANY_MAIL_ENABLED?: string;
  PROJECT_RUNS_ENABLED?: string;
  /** "true": companies can open postings. Off, a posting can only be a draft or closed. The AI service has the same setting. */
  REAL_POSTINGS_ENABLED?: string;
  /** "true": users who agreed to terms 1.4 can use their own API key for Code (code-keys.ts). */
  OWN_CODE_KEYS_ENABLED?: string;
  /** Model calls one own-key run may make. Default 500. */
  CODE_KEY_MAX_CALLS?: string;
  /** The container size of Code runs, the same value as in code-api. Only shows what 30 minutes cost; a run is held and charged by the size code-api sends. */
  CODE_INSTANCE?: string;
  BOT_SITE_ACTIONS_ENABLED?: string;
  /** N-105 browser-worker: service binding, or HTTPS origin + shared HMAC secret. */
  BROWSER_WORKER?: { fetch(input: Request): Promise<Response> };
  BROWSER_WORKER_ORIGIN?: string;
  BROWSER_WORKER_HMAC_SECRET?: string;
  /** Public origin used in live-view links. Empty returns a relative API path. */
  BROWSER_VIEWER_ORIGIN?: string;
  /** Signs the 60s one-time live-view token. Falls back to INTERNAL_API_SECRET. */
  BROWSER_VIEWER_SECRET?: string;
  APP_WEB_ORIGIN?: string;
  /** The web app for people; posting links open on it. */
  PERSONAL_WEB_ORIGIN?: string;
  OAUTH_REDIRECT_ORIGINS?: string;
  /** HTTPS origin OAuth callbacks are registered on; empty uses the request origin. */
  OAUTH_CALLBACK_ORIGIN?: string;
  OAUTH_CALLBACK_SERVICES?: string;
  PHONE_SMS_MODE?: string;
  /** HTTPS origin of the VPS sms-api. Sends with DISPATCH_SECRET; empty leaves SMS unconfigured. */
  SMS_API_ORIGIN?: string;
  PHONE_CODE_COOLDOWN_SEC?: string;
  PHONE_SEND_IP_DAILY?: string;
  PHONE_SEND_IPV4_DAILY?: string;
  PHONE_SEND_GLOBAL_HOURLY?: string;
  PHONE_CODE_TTL_SEC?: string;
  PHONE_CODE_MAX_ATTEMPTS?: string;
  /** Comma list of E.164 phones (team accounts) that enter push-bot without an open seat or an invite. */
  BOT_STAFF_PHONES?: string;
  /** Web origin of the invite page (<origin>/invite/<code>). Empty: the link opens the app only (pushbot://). Set it once the page is live. */
  BOT_INVITE_WEB_ORIGIN?: string;
  /** "true" admits every verified personal account to push-bot without a seat or invite. Off by default. */
  BOT_ACCESS_OPEN?: string;
  /** App Review login for push-bot: this one E.164 phone logs in with BOT_REVIEW_CODE, without SMS. Production only. */
  BOT_REVIEW_PHONE?: string;
  BOT_REVIEW_CODE?: string;
  NTS_SERVICE_KEY?: string;
  IAP_PRODUCT_PRO?: string;
  IAP_PRODUCT_ULTRA?: string;
  IAP_PRODUCT_TOPUP?: string;
  IAP_BOT_PRODUCT_PRO?: string;
  IAP_BOT_PRODUCT_ULTRA?: string;
  IAP_BOT_PRODUCT_TOPUP?: string;
  /** Limits of Code per plan as JSON (code-limits.ts). Unset: the numbers in the code. */
  CODE_LIMITS?: string;
  /** The most credits a going Code run counts with in the limits (code-limits.ts). Default 100. */
  CODE_RUNNING_CREDITS?: string;
  /** Price of cloud browser time in micro-USD an hour (browser-charge.ts). Unset: the price in the code. */
  BROWSER_MICRO_PER_HOUR?: string;
  STORE_SANDBOX_USER_IDS?: string;
  STORE_SANDBOX_PHONES?: string;
  APPLE_BUNDLE_ID?: string;
  APPLE_BOT_BUNDLE_ID?: string;
  APPLE_ROOT_PEM?: string;
  APPLE_IAP_KEY?: string;
  APPLE_IAP_KEY_ID?: string;
  APPLE_ISSUER_ID?: string;
  GOOGLE_PLAY_KEY?: string;
  GOOGLE_PLAY_PACKAGE?: string;
  GOOGLE_OIDC_AUDIENCE?: string;
  /** The service account the Play RTDN Pub/Sub push subscription signs as. */
  GOOGLE_OIDC_EMAIL?: string;
  EMAIL?: {
    send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<object | void>;
  };
}

export interface Deps {
  query: Query;
  transaction?: Transaction;
  now?: () => Date;
  fetch?: typeof fetch;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Replaced in tests, so a wait takes no time. */
  sleep?: (ms: number) => Promise<void>;
  mailer?: Mailer;
  sms?: SmsSender;
  stores?: StoreReceipts;
  /** Isolate-local cache for caller-independent reads. Absent in tests, so they always hit the fake database. */
  cache?: ReadCache<QueryResult>;
  /** Sentry exception capture. Injected so tests can observe it; the Worker entry supplies the real one. */
  capture?: (error: unknown, tags: Record<string, string>) => void;
  /** App crash forwarder. Injected so tests can observe it; defaults to captureAppCrash. */
  crash?: (report: AppCrashEvent) => void;
}

export interface UserRow {
  id: string;
  displayName: string;
  locale: string;
  timeZone?: string | null;
  email: string;
  provider: string;
  plan: string;
  subscriptionStatus: string;
  stripeCustomerId: string | null;
  periodEndsAt: string | null;
  createdAt: string;
  accountType: "PERSONAL" | "EMPLOYER";
  companyId: string | null;
  companyRole: string | null;
  termsVersion?: string | null;
}

/** What work without a request and a user needs: the hourly jobs. */
export type JobCtx = Pick<Ctx, "env" | "deps" | "now" | "traceId">;

export interface Ctx {
  request: Request;
  env: CoreEnv;
  deps: Deps;
  rid: string;
  /** The id of the main row this request makes, the same when its key runs again. */
  rowId?: string;
  /** x-trace-id from the caller, or rid when the caller sent none. */
  traceId?: string;
  url: URL;
  user: UserRow;
  /** Set while a sign-in request with an Idempotency-Key runs for the first time. */
  repeat?: Claim;
  now: Date;
}
