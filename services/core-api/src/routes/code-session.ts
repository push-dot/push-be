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

import { applyCodeHeaders, signCodeRequest } from "../../../code-api/src/hmac.ts";
import type { CodeSignInput } from "../../../code-api/src/hmac.ts";
import { CODE_OFF_MESSAGE, codeOff, codePlan } from "../../../code-api/src/plan.ts";
import { HttpError } from "../http.ts";
import type { Ctx } from "../types.ts";

export async function openCodeSession(ctx: Ctx, conversationId: string, approvalId: string): Promise<{ id: string; path: string }> {
  if (codeOff(ctx.env)) {throw new HttpError(403, "CODE_UNAVAILABLE", CODE_OFF_MESSAGE);}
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
  const path = "/internal/code/sessions";
  const body = JSON.stringify({
    userId: ctx.user.id,
    title: "Code",
    conversationId,
    approvalId,
    prompt: "Code 세션에서 진행",
  });
  const input: CodeSignInput = {
    ts: String(Math.floor(ctx.now.getTime() / 1000)),
    method: "POST",
    path,
    query: "",
    audience: "internal",
    actAs: ctx.user.id.toLowerCase(),
    plan,
    idempotencyKey: `approval:${approvalId}`,
    nonce: "",
    body,
  };
  const signed = await signCodeRequest(secret, input);
  const headers = new Headers({ "content-type": "application/json" });
  applyCodeHeaders(headers, input, signed);
  headers.set("x-trace-id", ctx.traceId ?? ctx.rid);
  const workerUrl = `https://code-api.internal${path}`;
  const request = new Request(workerUrl, { method: "POST", headers, body });
  const res = ctx.env.CODE
    ? await ctx.env.CODE.fetch(request)
    : await (ctx.deps.fetch ?? fetch)(new Request(
      origin ? `${origin}/api/v1/internal/code/sessions` : workerUrl,
      { method: "POST", headers, body },
    ));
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
