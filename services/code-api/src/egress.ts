/**
 * The only way the Code container reaches openrouter.ai when CODE_KEY_PROXY=1. The container's HTTPS is
 * intercepted (sandbox.ts) and lands here, where the run's key is added. The container never holds the key.
 * Nothing is logged: not the key, headers or bodies.
 */

import { PROXIED_HOST } from "./sandbox.ts";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/** The request.url comes from the Host header the container controls, so protocol and host are checked before the key is added. */
export function forwardToOpenRouter(request: Request, key: string, fetchImpl: (request: Request) => Promise<Response> = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.hostname !== PROXIED_HOST) {
    return Promise.resolve(json(403, { error: { code: "EGRESS_FORBIDDEN" } }));
  }
  if (!key) {return Promise.resolve(json(503, { error: { code: "RUN_KEY_UNAVAILABLE" } }));}
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set("authorization", `Bearer ${key}`);
  // The upstream Response is returned as is, so an SSE stream is not buffered.
  return fetchImpl(new Request(request, { headers }));
}
