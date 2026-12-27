/**
 * The only way a run on the user's own API key reaches api.anthropic.com or api.openai.com. The container's HTTPS to both
 * hosts lands here (sandbox.ts, OwnKeyEgress). The container holds a random token of its run; the key is asked from core
 * for each call that leaves, over the private binding, and forgotten after it. Nothing is logged: not the key, headers or bodies.
 */

import { HttpError, isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";
import { maskedBody } from "./model-mask.ts";
import type { KeyCompany } from "./models.ts";
import { OWN_KEY_HOSTS } from "./sandbox.ts";
import type { OwnRun } from "./sandbox.ts";
import type { SessionNamespace } from "./types.ts";
import { errorForLog } from "./error-log.ts";

/** The longest wait for a company's rate limit, once per call. Also the wait when the company names none. */
const MAX_WAIT_SEC = 20;

const API: Readonly<Record<KeyCompany, { path: string; fields: ReadonlySet<string>; toolTypes: ReadonlySet<string> }>> = {
  ANTHROPIC: {
    path: "/v1/messages",
    fields: new Set(["model", "max_tokens", "messages", "system", "tools", "tool_choice", "temperature", "top_p", "top_k", "stop_sequences", "stream", "thinking", "output_config"]),
    // A function tool of ours has no type here. Every other type is run, or defined, by the company.
    toolTypes: new Set(["", "custom"]),
  },
  OPENAI: {
    path: "/v1/responses",
    fields: new Set([
      "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "include", "stream", "stream_options",
      "max_output_tokens", "temperature", "top_p", "prompt_cache_key", "truncation",
    ]),
    toolTypes: new Set(["function"]),
  },
};
const CHOICES: ReadonlySet<string> = new Set(["auto", "any", "none", "tool", "function"]);
/** Beta features that change how our own tools and thinking are sent. The others add tools or price tiers of the company. */
const BETA = /^(thinking-binding-controls|structured-outputs|interleaved-thinking|fine-grained-tool-streaming|effort)-[\d-]+$/;

const NO_FUNDS = /insufficient_quota|billing_hard_limit_reached|billing_error|credit_balance_exhausted|enforced_spend_limit_reached|credit balance is too low/i;
const TOO_LONG = /prompt is too long|context_length_exceeded|exceeds the context window/i;

/** Tells the session that its run must end with this code. */
export type StopReport = (run: OwnRun, code: string, retryAfterSec: number | null) => Promise<void>;

export interface OwnKeyDeps {
  /** The run that may call now, or null between runs. */
  run: OwnRun | null;
  /** The key for one call, counted by core. Throws core's refusal. */
  key: (run: OwnRun) => Promise<string>;
  stop: StopReport;
  /** The answer to a request that is not a model call of the run (the gate's, which reports the host). */
  refuse: (request: Request) => Promise<Response>;
  fetchImpl?: (request: Request) => Promise<Response>;
  wait?: (ms: number) => Promise<void>;
}

const problem = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ type: "error", error: { type: code, code, message } }), { status, headers: { "content-type": "application/json" } });
/** 403 and no reason: the agent program ends on it. It would repeat a 429, a 5xx, and any answer that speaks of a rate limit. */
const ended = (): Response => problem(403, "run_ended", "Push Code ended this run.");

const typeOf = (value: Json): string => (isJsonObject(value) && typeof value.type === "string" ? value.type : "");

/** The body the company gets: the fields we know, only function tools, and nothing kept at OpenAI. */
function bodyFor(company: KeyCompany, sent: JsonObject): JsonObject {
  const { fields, toolTypes } = API[company];
  const body: JsonObject = Object.fromEntries(Object.entries(sent).filter(([name]) => fields.has(name)));
  const tools = Array.isArray(body.tools) ? body.tools.filter((tool) => isJsonObject(tool) && toolTypes.has(typeOf(tool))) : [];
  delete body.tools;
  if (tools.length) {body.tools = tools;}
  const choice = body.tool_choice;
  if (!tools.length || (isJsonObject(choice) && !CHOICES.has(typeOf(choice)))) {delete body.tool_choice;}
  if (company === "OPENAI") {body.store = false;}
  return body;
}

function headersFor(company: KeyCompany, request: Request, key: string): Headers {
  const headers = new Headers({ "content-type": "application/json", accept: request.headers.get("accept") ?? "*/*", "user-agent": "push-code" });
  if (company === "OPENAI") {
    headers.set("authorization", `Bearer ${key}`);
    return headers;
  }
  headers.set("x-api-key", key);
  headers.set("anthropic-version", "2023-06-01");
  const betas = (request.headers.get("anthropic-beta") ?? "").split(",").map((name) => name.trim()).filter((name) => BETA.test(name));
  if (betas.length) {headers.set("anthropic-beta", betas.join(","));}
  return headers;
}

const tokenOf = (request: Request): string =>
  request.headers.get("x-api-key") ?? (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");

function retryAfter(res: Response): number | null {
  const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : null;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One model call of a run on the user's key. The host comes from the container, so the address that is called is built here. */
export async function forwardOwnKey(request: Request, deps: OwnKeyDeps): Promise<Response> {
  const { run, key, stop, refuse, fetchImpl = (req) => fetch(req), wait = pause } = deps;
  const url = new URL(request.url);
  if (!run || url.protocol !== "https:" || url.host !== OWN_KEY_HOSTS[run.company] || tokenOf(request) !== run.token) {return refuse(request);}
  const { path } = API[run.company];
  if (request.method !== "POST" || url.pathname !== path) {return problem(403, "EGRESS_FORBIDDEN", "only model calls are allowed");}
  const sent: unknown = await request.json().catch(() => null);
  if (!isJsonObject(sent)) {return problem(400, "BAD_REQUEST", "the body must be JSON");}
  if (sent.model !== run.model) {return problem(403, "MODEL_NOT_ALLOWED", "only the model of this run is allowed");}
  const body = JSON.stringify(maskedBody(bodyFor(run.company, sent)));
  const end = async (code: string, retryAfterSec: number | null = null): Promise<Response> => {
    await stop(run, code, retryAfterSec).catch((error: unknown) => { console.error(`code run not told to stop: ${errorForLog(error)}`); });
    return ended();
  };
  for (let waited = false; ; waited = true) {
    let secret: string;
    try {
      // Asked again after a wait: the key could be deleted meanwhile, and a repeated call counts too.
      secret = await key(run);
    } catch (error) {
      if (error instanceof HttpError && error.status < 500) {return end(error.code);}
      return problem(503, "KEY_UNAVAILABLE", "the key could not be read");
    }
    let res: Response;
    try {
      res = await fetchImpl(new Request(`https://${OWN_KEY_HOSTS[run.company]}${path}`, {
        method: "POST", headers: headersFor(run.company, request, secret), body, redirect: "manual",
      }));
    } catch {
      return problem(502, "COMPANY_UNREACHABLE", "the company did not answer");
    }
    if (res.ok) {return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });}
    // Read, never passed on: OpenAI prints parts of the key in its errors.
    const said = await res.text().catch(() => "");
    if (res.status < 500 && NO_FUNDS.test(said)) {return end("CODE_KEY_NO_FUNDS");}
    if (res.status === 402) {return end("CODE_KEY_NO_FUNDS");}
    if (res.status === 401) {return end("CODE_KEY_REFUSED");}
    // Also the answer to a region the company does not serve, so the key itself can be good: it stays usable.
    if (res.status === 403) {return end("CODE_KEY_NOT_ALLOWED");}
    if (res.status === 429) {
      const after = retryAfter(res);
      if (waited || (after ?? 0) > MAX_WAIT_SEC) {return end("CODE_KEY_RATE_LIMITED", after);}
      await wait((after ?? MAX_WAIT_SEC) * 1000);
      continue;
    }
    // The agent program shortens the conversation when it reads this.
    if (TOO_LONG.test(said)) {return problem(400, "context_length_exceeded", "prompt is too long");}
    return problem(res.status >= 400 ? res.status : 502, "COMPANY_ERROR", `the company answered ${res.status}`);
  }
}

/** The session Durable Object path the proxy tells to end a run. */
export const STOP_PATH = "/internal/own-key-stop";

export const reportStop = (namespace: SessionNamespace | undefined, sessionId: string): StopReport => async (run, code, retryAfterSec) => {
  if (!namespace || !sessionId) {return;}
  await namespace.get(namespace.idFromName(sessionId)).fetch(new Request(`https://code-session${STOP_PATH}`, {
    method: "POST",
    headers: { "x-code-session": sessionId, "content-type": "application/json" },
    body: JSON.stringify({ runId: run.runId, code, retryAfterSec }),
  }));
};
