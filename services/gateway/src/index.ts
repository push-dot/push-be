import { neon, types } from "@neondatabase/serverless";
import { setTag, withSentry } from "@sentry/cloudflare";

import { withNeonRetry } from './db-retry.ts';
import { handle } from './handler.ts';
import type { Deps, FrontEnv, Query } from './handler.ts';
import { requestIdOf } from './http.ts';
import {
  logRequest, observabilityConfig, reportError, sentryOptions,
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
      const slots = env.DATABASE_URL ? neonSlots(env.DATABASE_URL) : undefined;
      response = await handle(request, env, { query, slots, waitUntil: later });
    } catch (error) {
      reportError(error, config, request, rid, { waitUntil: later });
      response = new Response(
        '{"error": {"code": "INTERNAL", "message": "internal error", "requestId": "", "details": null}}',
        { status: 500, headers: { "content-type": "application/json; charset=utf-8" } },
      );
    }
    logRequest(config, request, response, rid, startedAt, later);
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

function neonSlots(databaseUrl: string): NonNullable<Deps["slots"]> {
  const sql = neon(databaseUrl);
  return {
    async acquire(scope, holder, cap, ttlMs) {
      const results = await sql.transaction([
        sql.query("SELECT pg_advisory_xact_lock(hashtext($1))", [scope]),
        sql.query("DELETE FROM concurrency_slots WHERE scope = $1 AND expires_at <= now()", [scope]),
        sql.query(
          "INSERT INTO concurrency_slots (scope, holder, expires_at) "
          + "SELECT $1, $2, now() + ($4::int * interval '1 millisecond') "
          + "WHERE (SELECT count(*) FROM concurrency_slots WHERE scope = $1) < $3 "
          + "ON CONFLICT (scope, holder) DO UPDATE SET expires_at = EXCLUDED.expires_at "
          + "RETURNING holder",
          [scope, holder, cap, ttlMs],
        ),
      ]);
      return results[2].length > 0;
    },
    async renew(scope, holder, ttlMs) {
      await sql.query(
        "UPDATE concurrency_slots SET expires_at = now() + ($3::int * interval '1 millisecond') "
        + "WHERE scope = $1 AND holder = $2",
        [scope, holder, ttlMs],
      );
    },
    async release(scope, holder) {
      await sql.query("DELETE FROM concurrency_slots WHERE scope = $1 AND holder = $2", [scope, holder]);
    },
  };
}
