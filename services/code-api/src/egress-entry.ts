import type { WorkerEntrypoint } from "cloudflare:workers";

import { forwardToOpenRouter } from "./egress.ts";

class Unavailable<Props> {
  readonly ctx!: { readonly props: Props };
}

// "cloudflare:workers" exists only in the Workers runtime. The node tests import index.ts, so they get an inert base.
const Base: typeof WorkerEntrypoint = await import("cloudflare:workers").then((module) => module.WorkerEntrypoint, () => Unavailable);

/** ctx.exports.OpenRouterEgress({ props: { key } }): the binding passed to ctx.container.interceptOutboundHttps. */
export class OpenRouterEgress extends Base<{ key?: string }> {
  fetch(request: Request): Promise<Response> {
    return forwardToOpenRouter(request, this.ctx.props.key ?? "");
  }
}
