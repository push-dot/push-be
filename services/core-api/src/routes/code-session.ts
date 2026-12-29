/**
 * Opens a Code session when the user picks "Code 세션에서 진행" (option id
 * start_code) on an approval card. The code-api worker is independent: this
 * call is HMAC-signed and does not resume the bot job.
 *
 * TODO(a2ui): publish a PushCodeSession card that links to /code/:sessionId.
 * Card surfaces are built in services/ai/src/app/domain/a2ui.py (PushCodePlan
 * and PushCodeSession are not in the catalog yet) and the gateway only
 * forwards kinds in CARD_KINDS. Adding them changes the bot stream, so the
 * approval response carries codeSession for the app to open instead.
 */

import { outside } from "../outside.ts";
import { applyCodeHeaders, signCodeRequest } from "../../../code-api/src/hmac.ts";
import type { CodeSignInput } from "../../../code-api/src/hmac.ts";
import { CODE_OFF_MESSAGE, codePlan } from "../../../code-api/src/plan.ts";
import { HttpError } from "../http.ts";
import { requestLang, said } from "../reply-lang.ts";
import { codeEnabled } from "../switches.ts";
import type { Ctx } from "../types.ts";

/** One HMAC-signed POST to code-api as the user of `ctx`. `publicPath` is the path behind CODE_ORIGIN. */
const callCode = async (
  ctx: Ctx, call: { path: string; publicPath: string; audience: "user" | "internal"; idempotencyKey: string; nonce: string; body: string },
): Promise<Response> => {
  const secret = (ctx.env.CODE_HMAC_SECRET || "").trim();
  const origin = (ctx.env.CODE_ORIGIN || "").trim().replace(/\/$/, "");
  if (!secret || (!ctx.env.CODE && !origin)) {
    throw new HttpError(503, "NOT_CONFIGURED", "code api is not configured");
  }
  if (origin && !origin.startsWith("https://")) {
    throw new HttpError(500, "INTERNAL", "internal error");
  }
  const plan = codePlan(ctx.user.plan);
  if (!plan) {throw new HttpError(403, "PLAN_REQUIRED", "code sessions require the PRO plan", { requiredPlan: "PRO" });}
  const input: CodeSignInput = {
    ts: String(Math.floor(ctx.now.getTime() / 1000)),
    method: "POST",
    path: call.path,
    query: "",
    audience: call.audience,
    actAs: ctx.user.id.toLowerCase(),
    plan,
    idempotencyKey: call.idempotencyKey,
    nonce: call.nonce,
    body: call.body,
  };
  const signed = await signCodeRequest(secret, input);
  const headers = new Headers({ "content-type": "application/json" });
  applyCodeHeaders(headers, input, signed);
  headers.set("x-trace-id", ctx.traceId ?? ctx.rid);
  const workerUrl = `https://code-api.internal${call.path}`;
  const send = outside((input, init) => ctx.env.CODE
    ? ctx.env.CODE.fetch(new Request(input, init))
    // Not as a Request: Node loses the time limit of one when it cleans up memory.
    : (ctx.deps.fetch ?? fetch)(input, init), "codeSession");
  return send(!ctx.env.CODE && origin ? `${origin}${call.publicPath}` : workerUrl, { method: "POST", headers, body: call.body });
};

/** The stop button of a Code session (code-api `stream/cancel`): the running turn ends, a session without one is left alone. */
export const stopCodeSession = async (ctx: Ctx, sessionId: string): Promise<boolean> => {
  const path = `/api/v1/code/sessions/${sessionId}/stream/cancel`;
  const res = await callCode(ctx, { path, publicPath: path, audience: "user", idempotencyKey: "", nonce: crypto.randomUUID(), body: "" });
  return res.ok;
};

/** Ends the running turn of a session with an error of its own (code-api `/internal/code/sessions/{id}/end`). Nothing running is fine. */
export const endCodeSession = async (ctx: Ctx, sessionId: string, code: string): Promise<boolean> => {
  const path = `/internal/code/sessions/${sessionId}/end`;
  const res = await callCode(ctx, { path, publicPath: `/api/v1${path}`, audience: "internal", idempotencyKey: "", nonce: crypto.randomUUID(), body: JSON.stringify({ code }) });
  return res.ok;
};

export async function openCodeSession(ctx: Ctx, conversationId: string, approvalId: string): Promise<{ id: string; path: string }> {
  if (!codeEnabled(ctx)) {throw new HttpError(403, "CODE_UNAVAILABLE", CODE_OFF_MESSAGE);}
  const res = await callCode(ctx, {
    path: "/internal/code/sessions",
    publicPath: "/api/v1/internal/code/sessions",
    audience: "internal",
    idempotencyKey: `approval:${approvalId}`,
    nonce: "",
    body: JSON.stringify({
      userId: ctx.user.id,
      title: "Code",
      conversationId,
      approvalId,
      prompt: said({ ko: "Code 세션에서 진행", en: "Continue in Code" }, requestLang(ctx)),
    }),
  });
  const payload: unknown = await res.json().catch(() => null);
  const session = readSession(payload);
  if (!res.ok || !session) {
    const err = readError(payload);
    throw new HttpError(res.ok ? 502 : res.status, err.code, err.message);
  }
  return session;
}

function readSession(value: unknown): { id: string; path: string } | null {
  if (typeof value !== "object" || value === null || !("data" in value)) {return null;}
  const data = value.data;
  if (typeof data !== "object" || data === null || !("id" in data) || typeof data.id !== "string") {return null;}
  const path = "path" in data && typeof data.path === "string" ? data.path : `/code/${data.id}`;
  return { id: data.id, path };
}

interface Failure {
  code: string;
  message: string;
}

function readError(value: unknown): Failure {
  const empty: Failure = { code: "BAD_GATEWAY", message: "code api call failed" };
  if (typeof value !== "object" || value === null || !("error" in value)) {return empty;}
  const error = value.error;
  if (typeof error !== "object" || error === null) {return empty;}
  return {
    code: "code" in error && typeof error.code === "string" ? error.code : empty.code,
    message: "message" in error && typeof error.message === "string" ? error.message : empty.message,
  };
}
