/**
 * The only way the Code container reaches openrouter.ai when CODE_KEY_PROXY=1. The container's HTTPS is
 * intercepted (sandbox.ts) and lands here, where the run's key is added. The container never holds the key.
 * Nothing is logged: not the key, headers or bodies.
 */

import { PROXIED_HOST } from "./sandbox.ts";
import type { SessionNamespace } from "./types.ts";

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

/**
 * The only hosts the container may reach when CODE_EGRESS_ALLOWLIST=1. Exact names, no wildcards: add a host only
 * when a run needs it. openrouter.ai is served by OpenRouterEgress (it adds the key); it is listed so the gate never
 * calls it foreign.
 */
export const EGRESS_ALLOWLIST: ReadonlySet<string> = new Set([
  // git clone and push over HTTPS; a clone redirects release assets and raw files to the githubusercontent hosts.
  "github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com",
  // npm and yarn: the agent's own installs, and OpenCode fetching its provider package.
  "registry.npmjs.org", "registry.yarnpkg.com",
  // pip
  "pypi.org", "files.pythonhosted.org",
  // cargo
  "crates.io", "index.crates.io", "static.crates.io",
  // go modules
  "proxy.golang.org", "sum.golang.org",
  // the model
  PROXIED_HOST,
]);

/** The session Durable Object path the gate tells about a blocked host. */
export const BLOCKED_PATH = "/internal/network-blocked";

export interface GateDeps {
  allowed?: ReadonlySet<string>;
  /** Tells the session this host was blocked. Called with the host name only. */
  report: (host: string) => Promise<void>;
  fetchImpl?: (request: Request, init?: RequestInit) => Promise<Response>;
}

const refuse = (text: string): Response => new Response(text, { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Passes an HTTPS request to a listed host through untouched (the body stays a stream), and refuses everything else with a
 * 403 the tool prints. Plain HTTP is refused: every listed host speaks HTTPS. The request.url comes from the Host header the
 * container controls, so the host is taken from it and nothing else is trusted. Redirects are not followed here: the tool
 * follows them itself and the next host goes through the gate too. Headers and bodies are never read or logged.
 */
export async function gateRequest(request: Request, deps: GateDeps): Promise<Response> {
  const { allowed = EGRESS_ALLOWLIST, report, fetchImpl = (req, init) => fetch(req, init) } = deps;
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const listed = allowed.has(host);
  if (listed && url.protocol === "https:") {return fetchImpl(request, { redirect: "manual" });}
  await report(host).catch(() => undefined);
  return refuse(listed
    ? `Push Code blocked plain HTTP to ${host}: only HTTPS is allowed.`
    : `Push Code blocked network access to ${host}: this host is not on the allowlist.`);
}

/** Tells the session's Durable Object that the container tried to reach `host`. */
export async function reportBlocked(namespace: SessionNamespace | undefined, sessionId: string, host: string): Promise<void> {
  if (!namespace || !sessionId) {return;}
  await namespace.get(namespace.idFromName(sessionId)).fetch(new Request(`https://code-session${BLOCKED_PATH}`, {
    method: "POST",
    headers: { "x-code-session": sessionId, "content-type": "application/json" },
    body: JSON.stringify({ host }),
  }));
}
