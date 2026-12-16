import type { WorkerEntrypoint } from "cloudflare:workers";

import { forwardToOpenRouter, gateRequest, reportBlocked } from "./egress.ts";
import type { CodeEnv } from "./types.ts";

class Unavailable<Env, Props> {
  readonly env!: Env;
  readonly ctx!: { readonly props: Props };
}

// "cloudflare:workers" exists only in the Workers runtime. The node tests import index.ts, so they get an inert base.
const Base: typeof WorkerEntrypoint = await import("cloudflare:workers").then((module) => module.WorkerEntrypoint, () => Unavailable);

/** ctx.exports.OpenRouterEgress({ props: { key } }): the binding passed to ctx.container.interceptOutboundHttps. */
export class OpenRouterEgress extends Base<unknown, { key?: string }> {
  fetch(request: Request): Promise<Response> {
    return forwardToOpenRouter(request, this.ctx.props.key ?? "");
  }
}

/** ctx.exports.EgressGate({ props: { sessionId } }): the catch-all for the container's HTTP and HTTPS when CODE_EGRESS_ALLOWLIST=1. */
export class EgressGate extends Base<CodeEnv, { sessionId?: string }> {
  fetch(request: Request): Promise<Response> {
    return gateRequest(request, { report: (host) => reportBlocked(this.env.CODE_SESSIONS, this.ctx.props.sessionId ?? "", host) });
  }
}
