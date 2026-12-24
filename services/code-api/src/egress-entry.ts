import type { WorkerEntrypoint } from "cloudflare:workers";

import { ownRunKey } from "./core-runs.ts";
import { toolEnv } from "./durable.ts";
import { forwardToOpenRouter, gateRequest, reportAnswer, reportBlocked } from "./egress.ts";
import { forwardOwnKey, reportStop } from "./own-key.ts";
import type { OwnRun } from "./sandbox.ts";
import type { CodeEnv } from "./types.ts";

class Unavailable<Env, Props> {
  readonly env!: Env;
  readonly ctx!: { readonly props: Props };
}

// "cloudflare:workers" exists only in the Workers runtime. The node tests import index.ts, so they get an inert base.
const Base: typeof WorkerEntrypoint = await import("cloudflare:workers").then((module) => module.WorkerEntrypoint, () => Unavailable);

/** ctx.exports.OpenRouterEgress({ props: { key, sessionId, runId } }): the binding passed to ctx.container.interceptOutboundHttps. */
export class OpenRouterEgress extends Base<CodeEnv, { key?: string; sessionId?: string; runId?: string }> {
  fetch(request: Request): Promise<Response> {
    const { key = "", sessionId = "", runId = "" } = this.ctx.props;
    return forwardToOpenRouter(request, key, undefined, reportAnswer(this.env.CODE_SESSIONS, sessionId, runId));
  }
}

/** ctx.exports.EgressGate({ props: { sessionId } }): the catch-all for the container's HTTP and HTTPS when CODE_EGRESS_ALLOWLIST=1. */
export class EgressGate extends Base<CodeEnv, { sessionId?: string }> {
  fetch(request: Request): Promise<Response> {
    return gateRequest(request, { report: (host) => reportBlocked(this.env.CODE_SESSIONS, this.ctx.props.sessionId ?? "", host) });
  }
}

/** ctx.exports.OwnKeyEgress({ props: { sessionId, run } }): the container's api.anthropic.com and api.openai.com. The key is not in the props. */
export class OwnKeyEgress extends Base<CodeEnv, { sessionId?: string; run?: OwnRun | null }> {
  fetch(request: Request): Promise<Response> {
    const { sessionId = "", run = null } = this.ctx.props;
    const tools = toolEnv(this.env, globalThis.fetch.bind(globalThis), () => Date.now());
    return forwardOwnKey(request, {
      run,
      key: (own) => ownRunKey(tools, own.userId, own.runId),
      stop: reportStop(this.env.CODE_SESSIONS, sessionId),
      refuse: (req) => gateRequest(req, { report: (host) => reportBlocked(this.env.CODE_SESSIONS, sessionId, host) }),
    });
  }
}
