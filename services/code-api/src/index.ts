import { neon, types } from "@neondatabase/serverless";

import { CodeSession, durableHost, toolEnv } from "./durable.ts";
import { handle } from "./handler.ts";
import { data, errorResponse, requestIdOf } from "./http.ts";
import { CodeNonce, nonceStoreFrom } from "./nonce.ts";
import { postgresStore, rowsOf } from "./postgres.ts";
import type { Sql } from "./postgres.ts";
import { runnerFrom } from "./runner.ts";
import { SessionRuntime, localHost } from "./session.ts";
import type { CodeEnv } from "./types.ts";

export { CodeSession, CodeNonce };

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
  let runner;
  try {
    runner = runnerFrom(env.CODE_RUNNER);
  } catch (error) {
    console.error(`code-api runner: ${error instanceof Error ? error.message : String(error)}`);
    return errorResponse(500, "NOT_CONFIGURED", "code runner is not configured", rid);
  }
  const sql = sqlOverride ?? neonQuery(env.DATABASE_URL);
  const store = postgresStore(sql);
  const planOf = async (userId: string): Promise<string | null> => {
    const rows = await sql.query(`SELECT plan FROM users WHERE id = $1`, [userId]);
    const plan = rows[0]?.plan;
    return typeof plan === "string" ? plan : null;
  };
  const tools = toolEnv(env, globalThis.fetch.bind(globalThis), nowMs);
  const host = env.CODE_SESSIONS
    ? durableHost(env.CODE_SESSIONS)
    : localHost(new SessionRuntime(store, runner, now, tools, ctx?.waitUntil));
  const nonces = env.CODE_NONCES ? nonceStoreFrom(env.CODE_NONCES) : undefined;
  return handle(request, env, { store, host, now, nowMs, planOf, nonces, tools });
}

const worker = {
  fetch(request: Request, env: CodeEnv, ctx?: WorkerContext): Promise<Response> {
    return handleWorker(request, env, ctx);
  },
};

export default worker;
