declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Env = unknown, Props = unknown> {
    readonly env: Env;
    readonly ctx: { readonly props: Props };
    constructor();
  }
}
