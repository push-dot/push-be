/**
 * One Durable Object per Code session. The object owns the live run and
 * fans events out to every connected stream. waitUntil keeps the run going
 * after POST /start has already answered.
 */

import { errorForLog } from "./error-log.ts";
import { neon } from "@neondatabase/serverless";

import { ANSWER_PATH, BLOCKED_PATH } from "./egress.ts";
import { data, errorResponse, isJsonObject, requestIdOf } from "./http.ts";
import { postgresStore } from "./postgres.ts";
import { rowsOf } from "./postgres-rows.ts";
import type { Sql } from "./postgres.ts";
import { ContainerRunner } from "./agent.ts";
import { STOP_PATH } from "./own-key.ts";
import { coreRuns } from "./core-runs.ts";
import { machinesOff } from "./plan.ts";
import { NO_SANDBOX } from "./runner.ts";
import type { AgentRunner } from "./runner.ts";
import { containerSandbox, idleMsOf, instanceOf } from "./sandbox.ts";
import type { ContainerLike, EgressBinding, EgressFactory, OwnKeyFactory, OwnRun } from "./sandbox.ts";
import { SessionRuntime } from "./session.ts";
import type { SessionHost } from "./session.ts";
import { capsOf } from "./session-values.ts";
import type { ToolEnv } from "./session-values.ts";
import type { CodeEnv, SessionNamespace } from "./types.ts";

interface DoState {
  waitUntil(promise: Promise<unknown>): void;
  /** This session's container (wrangler.jsonc containers, scheduling_policy durable_object). */
  container?: ContainerLike;
  /** This worker's exports: OpenRouterEgress is the key proxy's entrypoint (egress-entry.ts). */
  exports?: {
    OpenRouterEgress?: (options: { props: { key: string; sessionId: string; runId?: string } }) => EgressBinding;
    /** The allowlist's catch-all entrypoint (egress-entry.ts). */
    EgressGate?: (options: { props: { sessionId: string } }) => EgressBinding;
    /** The proxy of runs on the user's own API key (egress-entry.ts). */
    OwnKeyEgress?: (options: { props: { sessionId: string; run: OwnRun | null } }) => EgressBinding;
  };
}

export function toolEnv(env: CodeEnv, fetchImpl: typeof fetch, nowMs: () => number): ToolEnv {
  return {
    secret: env.INTERNAL_API_SECRET || "",
    // The CORE binding wins: a worker-to-worker fetch over workers.dev does not reach the gateway.
    origin: env.CORE ? "" : env.CORE_ORIGIN || "",
    binding: env.CORE,
    fetchImpl,
    nowMs,
  };
}

export class CodeSession {
  private runtime: SessionRuntime | null = null;
  private runner: AgentRunner | null = null;
  private readonly state: DoState;
  private readonly env: CodeEnv;

  constructor(state: DoState, env: CodeEnv) {
    this.state = state;
    this.env = env;
  }

  fetch(request: Request): Promise<Response> {
    const rid = requestIdOf(request);
    // Only the EgressGate reaches this path (through the CODE_SESSIONS binding); the public routes never map to it.
    if (request.method === "POST" && new URL(request.url).pathname === BLOCKED_PATH) {return this.blocked(request, rid);}
    // Only OwnKeyEgress reaches this one, the same way.
    if (request.method === "POST" && new URL(request.url).pathname === STOP_PATH) {return this.endOwnRun(request, rid);}
    // Only OpenRouterEgress reaches this one, the same way.
    if (request.method === "POST" && new URL(request.url).pathname === ANSWER_PATH) {return this.modelAnswer(request, rid);}
    if (!this.env.DATABASE_URL) {return Promise.resolve(errorResponse(500, "NOT_CONFIGURED", "DATABASE_URL is not configured", rid));}
    if (!this.runtime) {
      const tools = toolEnv(this.env, globalThis.fetch.bind(globalThis), () => Date.now());
      const sessionId = request.headers.get("x-code-session") || "";
      let runner: AgentRunner;
      try {
        const gate = gateOf(this.state, this.env, sessionId);
        runner = runnerOf(this.state.container, tools, this.env.CODE_INSTANCE, this.env.CODE_IDLE_MS, egressOf(this.state, this.env, sessionId), gate, ownKeyOf(this.state, sessionId), () => machinesOff(this.env, Date.now()));
      } catch (error) {
        console.error(`code sandbox not set up: ${errorForLog(error)}`);
        return Promise.resolve(errorResponse(500, "NOT_CONFIGURED", error instanceof Error ? error.message : "sandbox is not configured", rid));
      }
      this.runner = runner;
      this.runtime = new SessionRuntime(
        postgresStore(neonQuery(this.env.DATABASE_URL)),
        runner,
        () => new Date(),
        tools,
        (promise) => this.state.waitUntil(promise),
        this.env.ATTACHMENTS,
        capsOf(this.env),
      );
    }
    return this.runtime.fetch(request);
  }

  private async blocked(request: Request, rid: string): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    const host = typeof body === "object" && body !== null && "host" in body && typeof body.host === "string" ? body.host : "";
    await this.runner?.networkBlocked?.(host);
    return data(202, { ok: true }, rid);
  }

  private async modelAnswer(request: Request, rid: string): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    if (isJsonObject(body) && typeof body.runId === "string" && typeof body.answered === "boolean") {
      this.runner?.modelAnswer?.(body.runId, body.answered);
    }
    return data(202, { ok: true }, rid);
  }

  private async endOwnRun(request: Request, rid: string): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    if (isJsonObject(body) && typeof body.runId === "string" && typeof body.code === "string") {
      this.runner?.endOwnRun?.(body.code, { runId: body.runId, retryAfterSec: typeof body.retryAfterSec === "number" ? body.retryAfterSec : null });
    }
    return data(202, { ok: true }, rid);
  }
}

/** The own-key proxy's factory for this session, or undefined where the worker does not export it: such runs then fail. */
function ownKeyOf(state: DoState, sessionId: string): OwnKeyFactory | undefined {
  const make = state.exports?.OwnKeyEgress;
  return make && ((run) => make({ props: { sessionId, run } }));
}

/** The key proxy's entrypoint factory, or undefined when CODE_KEY_PROXY is "0". */
export function egressOf(state: DoState, env: CodeEnv, sessionId = ""): EgressFactory | undefined {
  if (env.CODE_KEY_PROXY === "0") {
    if ((env.APP_ENV || "production") !== "development") {
      throw new Error("CODE_KEY_PROXY=0 is not allowed in production: the key proxy pins Code model calls to approved US providers (D4)");
    }
    // D4: the provider pin lives in the key proxy; CODE_KEY_PROXY=0 is for local tests only.
    return undefined;
  }
  const make = state.exports?.OpenRouterEgress;
  if (!make) {throw new Error("CODE_KEY_PROXY is on but the OpenRouterEgress export is missing");}
  return (key, runId) => make({ props: { key, sessionId, runId } });
}

/**
 * The allowlist's gate for this session, or undefined when CODE_EGRESS_ALLOWLIST is "0". The gate needs the key proxy:
 * with no internet, openrouter.ai is reachable only through OpenRouterEgress.
 */
export function gateOf(state: DoState, env: CodeEnv, sessionId: string): EgressBinding | undefined {
  if (env.CODE_EGRESS_ALLOWLIST === "0") {return undefined;}
  if (env.CODE_KEY_PROXY === "0") {throw new Error("CODE_EGRESS_ALLOWLIST=1 needs CODE_KEY_PROXY=1: without the key proxy the container could not reach openrouter.ai");}
  const make = state.exports?.EgressGate;
  if (!make) {throw new Error("CODE_EGRESS_ALLOWLIST is on but the EgressGate export is missing");}
  return make({ props: { sessionId } });
}

function runnerOf(
  container: ContainerLike | undefined, tools: ToolEnv, instance: string | undefined, idle: string | undefined, egress: EgressFactory | undefined, gate: EgressBinding | undefined,
  own: OwnKeyFactory | undefined, off: () => boolean,
): AgentRunner {
  if (!container) {return NO_SANDBOX;}
  return new ContainerRunner({ sandbox: containerSandbox(container, instanceOf(instance), Date.now, egress, idleMsOf(idle), gate, own, off), core: (userId) => coreRuns(tools, userId) });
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

export function durableHost(namespace: SessionNamespace): SessionHost {
  return {
    fetch(request: Request): Promise<Response> {
      const sessionId = request.headers.get("x-code-session") || "";
      return namespace.get(namespace.idFromName(sessionId)).fetch(request);
    },
  };
}
