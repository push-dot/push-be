/**
 * One Durable Object per Code session. The object owns the live run and
 * fans events out to every connected stream. waitUntil keeps the run going
 * after POST /start has already answered.
 */

import { neon } from "@neondatabase/serverless";

import { errorResponse, requestIdOf } from "./http.ts";
import { postgresStore, rowsOf } from "./postgres.ts";
import type { Sql } from "./postgres.ts";
import { ContainerRunner } from "./agent.ts";
import { coreRuns } from "./core-runs.ts";
import { NO_SANDBOX } from "./runner.ts";
import type { AgentRunner } from "./runner.ts";
import { containerSandbox, idleMsOf, instanceOf } from "./sandbox.ts";
import type { ContainerLike, EgressBinding, EgressFactory } from "./sandbox.ts";
import { SessionRuntime, capsOf } from "./session.ts";
import type { SessionHost, ToolEnv } from "./session.ts";
import type { CodeEnv, SessionNamespace } from "./types.ts";

interface DoState {
  waitUntil(promise: Promise<unknown>): void;
  /** This session's container (wrangler.jsonc containers, scheduling_policy durable_object). */
  container?: ContainerLike;
  /** This worker's exports: OpenRouterEgress is the key proxy's entrypoint (egress-entry.ts). */
  exports?: { OpenRouterEgress?: (options: { props: { key: string } }) => EgressBinding };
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
  private readonly state: DoState;
  private readonly env: CodeEnv;

  constructor(state: DoState, env: CodeEnv) {
    this.state = state;
    this.env = env;
  }

  fetch(request: Request): Promise<Response> {
    const rid = requestIdOf(request);
    if (!this.env.DATABASE_URL) {return Promise.resolve(errorResponse(500, "NOT_CONFIGURED", "DATABASE_URL is not configured", rid));}
    if (!this.runtime) {
      const tools = toolEnv(this.env, globalThis.fetch.bind(globalThis), () => Date.now());
      this.runtime = new SessionRuntime(
        postgresStore(neonQuery(this.env.DATABASE_URL)),
        runnerOf(this.state.container, tools, this.env.CODE_INSTANCE, this.env.CODE_IDLE_MS, egressOf(this.state, this.env)),
        () => new Date(),
        tools,
        (promise) => this.state.waitUntil(promise),
        this.env.ATTACHMENTS,
        capsOf(this.env),
      );
    }
    return this.runtime.fetch(request);
  }
}

/** The key proxy's entrypoint factory, or undefined when CODE_KEY_PROXY is not "1". */
export function egressOf(state: DoState, env: CodeEnv): EgressFactory | undefined {
  if (env.CODE_KEY_PROXY !== "1") {return undefined;}
  const make = state.exports?.OpenRouterEgress;
  if (!make) {throw new Error("CODE_KEY_PROXY is on but the OpenRouterEgress export is missing");}
  return (key) => make({ props: { key } });
}

function runnerOf(container: ContainerLike | undefined, tools: ToolEnv, instance: string | undefined, idle: string | undefined, egress: EgressFactory | undefined): AgentRunner {
  if (!container) {return NO_SANDBOX;}
  return new ContainerRunner({ sandbox: containerSandbox(container, instanceOf(instance), Date.now, egress, idleMsOf(idle)), core: (userId) => coreRuns(tools, userId) });
}

function neonQuery(databaseUrl: string): Sql {
  const sql = neon(databaseUrl);
  return {
    query: async (text, params) => rowsOf(await sql.query(text, params ?? [])),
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
