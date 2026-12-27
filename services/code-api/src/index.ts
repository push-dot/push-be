import { pictureReaderDue } from "./picture-from.ts";
import { agreedTerms } from "./terms.ts";
import { neon, types } from "@neondatabase/serverless";

import { sweepAttachments } from "./attachments.ts";
import { CodeSession, durableHost, toolEnv } from "./durable.ts";
import { EgressGate, OpenRouterEgress, OwnKeyEgress } from "./egress-entry.ts";
import { handle } from "./handler.ts";
import { errorForLog, maskLogs } from "./error-log.ts";
import { data, errorResponse, requestIdOf } from "./http.ts";
import { keyState } from "./key-state.ts";
import type { KeyCompany } from "./models.ts";
import { CodeNonce, nonceStoreFrom } from "./nonce.ts";
import { postgresStore } from "./postgres.ts";
import { rowsOf } from "./postgres-rows.ts";
import type { Sql } from "./postgres.ts";
import { NO_SANDBOX } from "./runner.ts";
import { SessionRuntime, localHost } from "./session.ts";
import { capsOf } from "./session-values.ts";
import { transferState } from "./transfer.ts";
import type { CodeEnv } from "./types.ts";

export { CodeSession, CodeNonce, EgressGate, OpenRouterEgress, OwnKeyEgress };

// OID 1114 timestamp, 1184 timestamptz. Leave the wire text alone so
// microseconds are not rounded through a JS Date.
types.setTypeParser(1114, (value: string) => value);
types.setTypeParser(1184, (value: string) => value);

interface WorkerContext {
  waitUntil?: (promise: Promise<unknown>) => void;
}

function neonQuery(databaseUrl: string): Sql {
  const sql = neon(databaseUrl);
  return {
    query: async (text, params) => rowsOf(await sql.query(text, params ?? [])),
    transaction: async (statements) => {
      const results = await sql.transaction(statements.map((statement) => sql.query(statement.text, statement.params ?? [])));
      return results.map((rows) => rowsOf(rows));
    },
  };
}

const now = (): Date => new Date();
const nowMs = (): number => Date.now();

export async function handleWorker(request: Request, env: CodeEnv, ctx?: WorkerContext, sqlOverride?: Sql): Promise<Response> {
  const rid = requestIdOf(request);
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && (path === "/healthz" || path === "/api/v1/healthz")) {
    return data(200, { status: "ok" }, rid);
  }
  if (!env.DATABASE_URL) {return errorResponse(500, "NOT_CONFIGURED", "DATABASE_URL is not configured", rid);}
  const production = (env.APP_ENV || "production") !== "development";
  if (production && !env.CODE_SESSIONS) {
    return errorResponse(500, "NOT_CONFIGURED", "code sessions are not configured", rid);
  }
  if (production && !env.CODE_NONCES) {
    return errorResponse(500, "NOT_CONFIGURED", "code replay store is not configured", rid);
  }
  const sql = sqlOverride ?? neonQuery(env.DATABASE_URL);
  const store = postgresStore(sql);
  const planOf = async (userId: string): Promise<string | null> => {
    const rows = await sql.query(`SELECT plan FROM users WHERE id = $1`, [userId]);
    const plan = rows[0]?.plan;
    return typeof plan === "string" ? plan : null;
  };
  const termsOf = (userId: string) => agreedTerms((text, params) => sql.query(text, params), userId);
  const transferOf = (userId: string) => transferState((text, params) => sql.query(text, params), userId);
  const keyStateOf = (userId: string, company: KeyCompany) => keyState((text, params) => sql.query(text, params), userId, company);
  const tools = toolEnv(env, globalThis.fetch.bind(globalThis), nowMs);
  const host = env.CODE_SESSIONS
    ? durableHost(env.CODE_SESSIONS)
    // Runs need the CodeSession container. Without the binding (development only) a run fails with SANDBOX_UNAVAILABLE.
    : localHost(new SessionRuntime(store, NO_SANDBOX, now, tools, ctx?.waitUntil, env.ATTACHMENTS, capsOf(env)));
  const nonces = env.CODE_NONCES ? nonceStoreFrom(env.CODE_NONCES) : undefined;
  return handle(request, env, { store, host, now, nowMs, planOf, termsOf, transferOf, keyStateOf, nonces, tools, bucket: env.ATTACHMENTS, readsPictures: pictureReaderDue(env.PICTURE_READER_FROM, now()) });
}

/** Cron: unused uploads and the R2 objects of deleted attachments. */
export async function runScheduled(env: CodeEnv, sqlOverride?: Sql): Promise<void> {
  if (!env.DATABASE_URL || !env.ATTACHMENTS) {
    console.error("code-api cron: DATABASE_URL or ATTACHMENTS is not configured");
    return;
  }
  const store = postgresStore(sqlOverride ?? neonQuery(env.DATABASE_URL));
  await sweepAttachments(store, env.ATTACHMENTS, now());
}

maskLogs();

const worker = {
  fetch(request: Request, env: CodeEnv, ctx?: WorkerContext): Promise<Response> {
    return handleWorker(request, env, ctx);
  },
  scheduled(_event: unknown, env: CodeEnv, ctx: { waitUntil: (promise: Promise<unknown>) => void }): void {
    ctx.waitUntil(runScheduled(env).catch((error: unknown) => {
      console.error(`code-api cron failed: ${errorForLog(error)}`);
    }));
  },
};

export default worker;
