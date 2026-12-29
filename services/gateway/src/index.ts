import { neon, types } from "@neondatabase/serverless";
import { setTag, withSentry } from "@sentry/cloudflare";

import { withNeonRetry } from './db-retry.ts';
import { handle } from './handler.ts';
import type { Deps, FrontEnv, Query } from './handler.ts';
import { requestIdOf } from './http.ts';
import { maskLogs } from './error-log.ts';
import {
  logRequest, observabilityConfig, reportError, reportServerError, sentryOptions,
} from './observability.ts';

// OID 1114 timestamp, 1184 timestamptz. Leave the wire text alone so
// microseconds are not rounded through a JS Date.
types.setTypeParser(1114, (value: string) => value);
types.setTypeParser(1184, (value: string) => value);

const SERVICE = "gateway";

interface WorkerContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** `ExecutionContext.waitUntil` throws if it is called without its receiver. */
function schedule(ctx?: WorkerContext): ((promise: Promise<unknown>) => void) | undefined {
  if (!ctx?.waitUntil) {return undefined;}
  return (promise) => { ctx.waitUntil?.call(ctx, promise); };
}

maskLogs();

const worker = {
  async fetch(request: Request, env: FrontEnv, ctx?: WorkerContext): Promise<Response> {
    const rid = requestIdOf(request);
    const config = observabilityConfig(env, SERVICE);
    const startedAt = Date.now();
    const later = schedule(ctx);
    if (config.sentryDsn) {setTag("request_id", rid);}
    let response: Response;
    try {
      const query: Query = env.DATABASE_URL
        ? neonQuery(env.DATABASE_URL)
        : async () => {
          throw new Error("DATABASE_URL is not configured");
        };
      const slots = env.DATABASE_URL ? neonSlots(query) : undefined;
      response = await handle(request, env, { query, slots, waitUntil: later, rid });
    } catch (error) {
      reportError(error, config, request, rid, { waitUntil: later });
      response = new Response(
        '{"error": {"code": "INTERNAL", "message": "internal error", "requestId": "", "details": null}}',
        { status: 500, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }
    logRequest(config, request, response, rid, startedAt, later);
    reportServerError(env, response.status, later);
    return response;
  },
};

export default withSentry((env: FrontEnv) => sentryOptions(observabilityConfig(env, SERVICE)), worker);

function neonQuery(databaseUrl: string): Query {
  const sql = neon(databaseUrl);
  return withNeonRetry(async (text, params) => {
    const rows = await sql.query(text, params);
    return rows;
  });
}

const SLOT_ACQUIRE = "SELECT concurrency_slot_acquire($1, $2, $3::int, $4::int) AS ok";
const SLOT_RENEW = "UPDATE concurrency_slots SET expires_at = now() + ($3::int * interval '1 millisecond') WHERE scope = $1 AND holder = $2";
const SLOT_RELEASE = "DELETE FROM concurrency_slots WHERE scope = $1 AND holder = $2";

// The lock, expiry and insert run in one database function (migration 0158), so every call is one checked statement.
function neonSlots(query: Query): NonNullable<Deps["slots"]> {
  return {
    async acquire(scope, holder, cap, ttlMs) {
      const rows = await query(SLOT_ACQUIRE, [scope, holder, cap, ttlMs]);
      return rows[0]?.ok === true;
    },
    async renew(scope, holder, ttlMs) {
      await query(SLOT_RENEW, [scope, holder, ttlMs]);
    },
    async release(scope, holder) {
      await query(SLOT_RELEASE, [scope, holder]);
    },
  };
}
