declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Props = unknown> {
    readonly ctx: { readonly props: Props };
    constructor();
  }
}
