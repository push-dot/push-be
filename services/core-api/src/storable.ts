import { storableJson, storableUrl } from "../../../packages/contracts/src/storable.ts";
import type { Ctx } from "./types.ts";

// A webhook is signed over its bytes, a signed internal call goes as it came, and the vault stores what was typed.
const AS_SENT = /^\/api\/v1\/(vault|webhooks|internal)\/|\/webhook(\/|$)/;

/** The request as the routes read it. Hashes and signatures of the body are taken before this, from what was sent. */
export const storableCtx = async (ctx: Ctx, path: string): Promise<Ctx> => {
  if (AS_SENT.test(path)) {return ctx;}
  const url = storableUrl(ctx.url);
  const { request } = ctx;
  // A source sent as text/plain is the person's file.
  const json = path === "/api/v1/sources"
    ? /^application\/([\w.+-]+\+)?json/i
    : /^(application\/([\w.+-]+\+)?json|text\/plain|$)/i;
  const raw = request.body && json.test(request.headers.get("content-type") ?? "") ? await request.clone().text() : "";
  const body = storableJson(raw);
  if (body === raw) {return url === ctx.url ? ctx : { ...ctx, url };}
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return { ...ctx, url, request: new Request(url, { method: request.method, headers, body, signal: request.signal }) };
};
