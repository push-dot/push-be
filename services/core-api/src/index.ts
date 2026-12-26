import { Client, neon, types } from "@neondatabase/serverless";
import { setTag, withSentry } from "@sentry/cloudflare";

import { inTransaction } from './db.ts';
import type { QueryResult, Transaction } from './db.ts';
import { handle } from './handler.ts';
import type { CoreEnv } from './handler.ts';
import { requestIdOf, traceIdOf } from './http.ts';
import { copyAccessLog, expireAccessLog } from "./access-log.ts";
import { reportAiBalance } from "./ai-balance.ts";
import { AuthCache } from "./auth-cache.ts";
import { ReadCache } from "./read-cache.ts";
import { handleInboundEmail } from "./email-handler.ts";
import type { InboundEmailMessage } from "./email-handler.ts";
import { purgeExpiredAuditPartitions, purgeOldAdminAccessLog, purgeOldBrowserActions } from "./audit.ts";
import { sweepPaymentRecords } from "./billing/payment-retention.ts";
import { purgeFiles, sweepOrphans } from "./files.ts";
import { purgeEphemeral } from "./routes/vault.ts";
import { purgeSignInRepeats } from "./sign-in-repeat.ts";
import { assertTestMail, keepsTestMail, purgeTestMails } from "./mail/test-mail.ts";
import { purgeMailSends } from "./mail/mail-limit.ts";
import { purgeOldGoogleEvents } from "./routes/google-calendar.ts";
import { retryRevocations } from "./oauth-revocations.ts";
import { closeStrandedRuns } from "./project-run-close.ts";
import { settleDueRuns } from "./run-settle.ts";
import { errorForLog } from "./error-log.ts";
import { watchServers } from "./server-watch.ts";
import {
  logRequest, observabilityConfig, reportError, sentryOptions,
} from "./observability.ts";
import { ignored } from "./ignored.ts";

types.setTypeParser(1082, (value: string) => value);
types.setTypeParser(1114, (value: string) => value);
types.setTypeParser(1184, (value: string) => value);

const readCache = new ReadCache<QueryResult>();
const authCache = new AuthCache();

const SERVICE = "core-api";
/** The three crons of wrangler.jsonc; test/scheduled.test.ts keeps both sides the same. */
export const HOURLY_CRON = "15 * * * *";
export const DAILY_CRON = "45 3 * * *";
export const WATCH_CRON = "*/15 * * * *";

interface WorkerContext {
  waitUntil?: (promise: Promise<unknown>) => void;
  passThroughOnException?: () => void;
}

const queryOf = (env: CoreEnv) => (env.DATABASE_URL
  ? neonQuery(env.DATABASE_URL)
  : async () => {
    throw new Error("DATABASE_URL is not configured");
  });

const worker = {
  async email(message: InboundEmailMessage, env: CoreEnv, _ctx?: WorkerContext): Promise<void> {
    await handleInboundEmail(message, env, { query: queryOf(env) });
  },
  async fetch(request: Request, env: CoreEnv, ctx?: WorkerContext): Promise<Response> {
    assertTestMail(env);
    const rid = requestIdOf(request);
    const traceId = traceIdOf(request) || rid;
    const config = observabilityConfig(env, SERVICE);
    const startedAt = Date.now();
    if (config.sentryDsn) {setTag("request_id", rid);}
    let response: Response;
    try {
      const waitUntil = ctx?.waitUntil;
      response = await handle(request, env, {
        query: queryOf(env),
        cache: readCache,
        authCache,
        ...(env.DATABASE_URL ? { transaction: neonTransaction(env.DATABASE_URL) } : undefined),
        ...(waitUntil ? { waitUntil: (promise: Promise<unknown>) => waitUntil.call(ctx, promise) } : undefined),
      });
    } catch (error) {
      reportError(error, config, request, rid, { waitUntil: ctx?.waitUntil }, traceId);
      response = new Response(
        '{"error": {"code": "INTERNAL", "message": "internal error", "requestId": "", "details": null}}',
        { status: 500, headers: { "content-type": "application/json; charset=utf-8", "x-trace-id": traceId } },
      );
    }
    logRequest(config, request, response, rid, startedAt, ctx?.waitUntil,
      response.headers.get("x-trace-id") || traceId);
    return response;
  },
  async scheduled(event: { cron: string; scheduledTime: number }, env: CoreEnv, ctx: { waitUntil: (promise: Promise<unknown>) => void }): Promise<void> {
    assertTestMail(env);
    const deps = { query: queryOf(env), ...(env.DATABASE_URL ? { transaction: neonTransaction(env.DATABASE_URL) } : undefined) };
    if (event.cron === WATCH_CRON) {
      ctx.waitUntil(watchServers({ env, deps, now: new Date(event.scheduledTime) }).catch((error: unknown) => {
        console.error(`scheduled server watch threw: ${errorForLog(error)}`);
      }));
      return;
    }
    if (event.cron === DAILY_CRON) {
      // Only STORAGE_SWEEP_QUEUE=1 queues orphans for deletion; anything else logs what it would queue.
      const mode = env.STORAGE_SWEEP_QUEUE === "1" ? "queue" : "log";
      ctx.waitUntil(sweepOrphans(deps.query, { files: env.FILES, images: env.IMAGES }, new Date(), mode).catch((error: unknown) => {
        console.error(`scheduled orphan sweep threw: ${errorForLog(error)}`);
      }));
      ctx.waitUntil(purgeSignInRepeats(deps.query, new Date()).catch((error: unknown) => {
        console.error(`scheduled sign-in repeat purge threw: ${errorForLog(error)}`);
      }));
      const request = new Request("https://core.internal/api/v1/internal/memory-tidy/run", {
        method: "POST",
        headers: { authorization: `Bearer ${env.INTERNAL_JOB_TOKEN ?? ""}` },
      });
      ctx.waitUntil(handle(request, env, deps).then(
        (res) => {
          if (!res.ok) {console.error(`scheduled job memory-tidy/run failed with status ${res.status}`);}
        },
        (error: unknown) => {
          console.error(`scheduled job memory-tidy/run threw: ${errorForLog(error)}`);
        },
      ));
      return;
    }
    if (event.cron !== HOURLY_CRON) {
      console.error(`scheduled: unknown cron ${event.cron}`);
      return;
    }
    if (!env.INTERNAL_JOB_TOKEN?.trim()) {console.error("scheduled jobs: INTERNAL_JOB_TOKEN is not configured, every job will answer 503");}
    for (const path of ["notifications/run", "billing/toss-renew", "calendar-watch/renew"]) {
      const request = new Request(`https://core.internal/api/v1/internal/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${env.INTERNAL_JOB_TOKEN ?? ""}` },
      });
      ctx.waitUntil(handle(request, env, deps).then(
        (res) => {
          if (!res.ok) {console.error(`scheduled job ${path} failed with status ${res.status}`);}
        },
        (error: unknown) => {
          console.error(`scheduled job ${path} threw: ${errorForLog(error)}`);
        },
      ));
    }
    ctx.waitUntil(reportAiBalance(env).catch((error: unknown) => {
      console.error(`scheduled balance report threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(settleDueRuns({ env, deps }).catch((error: unknown) => {
      console.error(`scheduled run settlement threw: ${errorForLog(error)}`);
    }).then(() => closeStrandedRuns({ env, deps, now: new Date() })).catch((error: unknown) => {
      console.error(`scheduled stranded run close threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(copyAccessLog(deps.query, env.ACCESS_LOG, new Date()).catch((error: unknown) => {
      console.error(`scheduled access log copy threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(expireAccessLog(deps.query, env.ACCESS_LOG, Number(env.ACCESS_LOG_DAYS ?? "730"), new Date()).catch((error: unknown) => {
      console.error(`scheduled access log expiry threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(purgeMailSends(deps.query, new Date()).catch((error: unknown) => {
      console.error(`scheduled mail count purge threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(purgeEphemeral(deps.query, new Date()).catch((error: unknown) => {
      console.error(`scheduled vault purge threw: ${errorForLog(error)}`);
    }));
    if (keepsTestMail(env)) {
      ctx.waitUntil(purgeTestMails(deps.query).catch((error: unknown) => {
        console.error(`scheduled test mail purge threw: ${errorForLog(error)}`);
      }));
    }
    ctx.waitUntil(purgeFiles(deps.query, { files: env.FILES, images: env.IMAGES }, new Date()).catch((error: unknown) => {
      console.error(`scheduled file purge threw: ${errorForLog(error)}`);
    }));
    // D13: audit access records stay 12 months, browser_actions 1 year, admin_access_log 2 years.
    ctx.waitUntil(purgeExpiredAuditPartitions(deps.query, 12).then(
      (dropped) => {
        if (dropped > 0) {console.info(`scheduled audit retention dropped ${dropped} partitions`);}
      },
      (error: unknown) => {
        console.error(`scheduled audit retention threw: ${errorForLog(error)}`);
      },
    ));
    // D13
    ctx.waitUntil(purgeOldBrowserActions(deps.query).then(
      (deleted) => {
        if (deleted > 0) {console.info(`scheduled browser action retention deleted ${deleted} rows`);}
      },
      (error: unknown) => {
        console.error(`scheduled browser action retention threw: ${errorForLog(error)}`);
      },
    ));
    ctx.waitUntil(purgeOldGoogleEvents(deps.query).then(
      (deleted) => {
        if (deleted > 0) {console.info(`scheduled google event retention deleted ${deleted} rows`);}
      },
      (error: unknown) => {
        console.error(`scheduled google event retention threw: ${errorForLog(error)}`);
      },
    ));
    // D13
    ctx.waitUntil(purgeOldAdminAccessLog(deps.query).then(
      (deleted) => {
        if (deleted > 0) {console.info(`scheduled admin access retention deleted ${deleted} rows`);}
      },
      (error: unknown) => {
        console.error(`scheduled admin access retention threw: ${errorForLog(error)}`);
      },
    ));
    ctx.waitUntil(sweepPaymentRecords(deps.query).catch((error: unknown) => {
      console.error(`scheduled payment record sweep threw: ${errorForLog(error)}`);
    }));
    ctx.waitUntil(retryRevocations(deps, env, new Date()).catch((error: unknown) => {
      console.error(`scheduled oauth revocation retry threw: ${errorForLog(error)}`);
    }));
  },
};

export default withSentry((env: CoreEnv) => sentryOptions(observabilityConfig(env, SERVICE)), worker);

function neonQuery(databaseUrl: string) {
  const sql = neon(databaseUrl);
  return async (text: string, params: Array<unknown> = []): Promise<QueryResult> => {
    const result = await sql.query(text, params, { fullResults: true });
    const rows: QueryResult["rows"] = result.rows || [];
    return { rows, rowCount: result.rowCount ?? rows.length };
  };
}

// Neon's HTTP queries are one statement each; an interactive transaction needs a WebSocket client, opened and closed per transaction.
export function neonTransaction(databaseUrl: string): Transaction {
  return async (work) => {
    const client = new Client(databaseUrl);
    await client.connect();
    try {
      return await inTransaction(client, work);
    } finally {
      // A failed close after COMMIT must not turn a committed run into an error or drop its kick.
      await client.end().catch(() => ignored("the transaction has ended already"));
    }
  };
}
