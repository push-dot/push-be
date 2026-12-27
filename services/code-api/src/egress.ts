/**
 * The only way the Code container reaches openrouter.ai when CODE_KEY_PROXY=1. The container's HTTPS is
 * intercepted (sandbox.ts) and lands here, where the run's key is added. The container never holds the key.
 * Nothing is logged: not the key, headers or bodies.
 */

import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { isJsonObject } from "./http.ts";
import type { JsonObject } from "./http.ts";
import { maskedBody } from "./model-mask.ts";
import { providerFor } from "./providers.ts";
import { PROXIED_HOST } from "./sandbox.ts";
import type { SessionNamespace } from "./types.ts";
import { errorForLog } from "./error-log.ts";

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/** The model calls OpenCode makes through @openrouter/ai-sdk-provider. Other paths, like GET /models, pass through. */
const PINNED_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/chat/completions",
  "/api/v1/completions",
  "/api/v1/responses",
]);

/** Stands for a 402 answer, so the provider's own text never enters the container. agent.ts looks for it. */
export const NO_FUNDS_MARK = "push_provider_no_funds";

/** The session Durable Object path the key proxy tells about a model call. */
export const ANSWER_PATH = "/internal/model-answer";

/** True: a model answer arrived. False: OpenRouter refused the call with 402. */
export type AnswerReport = (answered: boolean) => Promise<void>;

/** A body of a path with no pin: masked string by string when it is JSON, as one text when it is not. */
function maskedText(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) ? JSON.stringify(maskedBody(parsed)) : maskSensitiveNumbers(text);
  } catch {
    return maskSensitiveNumbers(text);
  }
}

/**
 * The request.url comes from the Host header the container controls, so protocol and host are checked before the key is added.
 * Model calls are pinned to the approved US providers (D4): the container's provider choice is replaced, and a model
 * with no pin is refused. Other requests pass through untouched.
 */
export async function forwardToOpenRouter(
  request: Request, key: string, fetchImpl: (request: Request) => Promise<Response> = fetch, report?: AnswerReport,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.hostname !== PROXIED_HOST) {
    return json(403, { error: { code: "EGRESS_FORBIDDEN" } });
  }
  if (!key) {return json(503, { error: { code: "RUN_KEY_UNAVAILABLE" } });}
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  headers.set("authorization", `Bearer ${key}`);
  // A report that fails must not break the run. The answer is handed on; core still charges a run that counted tokens.
  const recordAnswer = async (): Promise<void> => {
    await report?.(true).catch(() => { console.error("code model answer not recorded"); });
  };
  // Any content type: OpenRouter reads the body as JSON either way, so a missing header must not skip the pin.
  if (request.method === "POST" && PINNED_PATHS.has(url.pathname)) {
    let body: JsonObject = {};
    try {
      const parsed: unknown = JSON.parse(await request.text());
      if (isJsonObject(parsed)) {body = parsed;}
    } catch {
      return json(400, { error: { code: "BAD_REQUEST" } });
    }
    const pin = providerFor(String(body.model ?? ""));
    if (!pin) {return json(400, { error: { code: "MODEL_NOT_ALLOWED" } });}
    body.provider = { ...pin };
    delete body.models;
    headers.delete("content-length");
    headers.set("content-type", "application/json");
    const answer = await fetchImpl(new Request(request, { method: "POST", body: JSON.stringify(maskedBody(body)), headers }));
    // Told before the container gets the answer, so a later 402 finds it on record.
    if (answer.ok) {await recordAnswer();}
    if (answer.status !== 402) {return answer;}
    await report?.(false).catch(() => { console.error("code model refusal not recorded"); });
    return json(402, { error: { message: NO_FUNDS_MARK, code: 402 } });
  }
  // The upstream Response is returned as is, so an SSE stream is not buffered.
  if (request.method === "POST") {headers.delete("content-length");}
  const passed = await fetchImpl(request.method === "POST"
    ? new Request(request, { method: "POST", body: maskedText(await request.text()), headers })
    : new Request(request, { headers }));
  // A POST on any other path can be answered by a model too, so it counts.
  if (request.method === "POST" && passed.ok) {await recordAnswer();}
  return passed;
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
  await report(host).catch((error: unknown) => { console.error(`blocked host not told to the session: ${errorForLog(error)}`); });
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

/** Tells the session's Durable Object what a model call of the run `runId` got. */
export const reportAnswer = (namespace: SessionNamespace | undefined, sessionId: string, runId: string): AnswerReport => async (answered) => {
  if (!namespace || !sessionId || !runId) {return;}
  await namespace.get(namespace.idFromName(sessionId)).fetch(new Request(`https://code-session${ANSWER_PATH}`, {
    method: "POST",
    headers: { "x-code-session": sessionId, "content-type": "application/json" },
    body: JSON.stringify({ runId, answered }),
  }));
};
