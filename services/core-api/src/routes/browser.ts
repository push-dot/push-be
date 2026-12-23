/** Browser worker integration: the append-only action log (I-10) and live-view tokens (J-31).
 *
 * The AI and the browser-worker call /internal/browser/* as the user. The only public route is
 * the viewer URL: it is a 60 second, one-time, core-signed token that redirects to Browser Run's
 * Live View. The raw Live View URL never reaches the app.
 */

import { recordAuditEvent } from "../audit.ts";
import { recordBrowserUsage } from "../browser-charge.ts";
import { browserWorkerLiveView } from "../browser-worker.ts";
import { one, query } from "../db.ts";
import { HttpError, data, noContent } from "../http.ts";
import { siteWritesOff } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { issueSessionToken, verifySessionToken } from "../vault/session-token.ts";
import { readObject } from "./recruiting-shared.ts";

export const BROWSER_ACTIONS = "/api/v1/internal/browser/actions";
export const BROWSER_USAGE = "/api/v1/internal/browser/usage";
export const BROWSER_VIEWER_TOKEN = "/api/v1/internal/browser/viewer-token";
export const BROWSER_VIEWER = "/api/v1/browser/viewer";

const VIEWER_TTL_MS = 60_000;
const ACTIONS = new Set([
  "open", "snapshot", "fill", "submit", "view", "live_view", "close",
  "click", "type", "select", "upload", "fill_secret",
]);
const OUTCOMES = new Set([
  "ok", "submitted", "refused", "blocked", "left_site", "closed", "changed", "error",
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const viewerSecret = (ctx: Ctx): string =>
  (ctx.env.BROWSER_VIEWER_SECRET || ctx.env.INTERNAL_API_SECRET || "").trim();

const text = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") {return null;}
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
};

const httpsOrigin = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length > 300) {return null;}
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) {return null;}
    return url.origin;
  } catch {
    return null;
  }
};

/** I-10: the only write path into browser_actions. Values never enter the row. */
export const recordBrowserAction = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const action = text(body.action, 40);
  const origin = httpsOrigin(body.origin);
  const outcome = text(body.outcome, 40);
  if (!action || !ACTIONS.has(action) || !origin || !outcome || !OUTCOMES.has(outcome)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid browser action");
  }
  const path = typeof body.path === "string" ? body.path.slice(0, 300) : "";
  if (path.includes("?") || /[\r\n]/.test(path)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid browser path");
  }
  const elementLabel = body.elementLabel === undefined ? null : text(body.elementLabel, 80);
  const refusal = body.refusalReason === undefined ? null : text(body.refusalReason, 80);
  if (refusal !== null && !/^[A-Z][A-Z0-9_]*$/.test(refusal)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid refusal reason");
  }
  const approvalId = body.approvalId === undefined ? null : text(body.approvalId, 36);
  if (approvalId !== null && !UUID.test(approvalId)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid approval id");
  }
  const snapshotId = body.snapshotId === undefined ? null : text(body.snapshotId, 80);
  const formHash = body.formHash === undefined ? null : text(body.formHash, 64);
  if (formHash !== null && !/^[0-9a-f]{64}$/.test(formHash)) {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid form hash");
  }
  const rawLabels = body.fieldLabels;
  const fieldLabels = Array.isArray(rawLabels)
    ? rawLabels.filter((label): label is string => (
        typeof label === "string" && label.length > 0 && label.length <= 80 && !/[\r\n]/.test(label)
      )).slice(0, 40)
    : [];
  // Where the Bot only reads sites there is no row: the audit event names the host alone.
  if (!siteWritesOff(ctx.env)) {await query(
    ctx.deps.query,
    `INSERT INTO browser_actions (
       user_id, action, origin, path, element_label, outcome, refusal_reason,
       approval_id, snapshot_id, form_hash, field_labels)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      ctx.user.id, action, origin, path, elementLabel, outcome, refusal,
      approvalId, snapshotId, formHash, fieldLabels,
    ],
  );}
  await recordAuditEvent(ctx.deps.query, {
    eventCode: `browser.${action}`,
    trigger: "bot_turn",
    step: "browser.action",
    actor: { kind: "bot_turn", userId: ctx.user.id, actAsUserId: ctx.user.id },
    targetId: new URL(origin).hostname,
    args: { action, fields: fieldLabels },
    refusalReason: refusal,
  });
  return noContent(ctx.rid);
};

/** J-31: a 60 second, one-time viewer token. The app opens the returned URL. */
export const issueViewerToken = async (ctx: Ctx): Promise<Response> => {
  const secret = viewerSecret(ctx);
  if (!secret) {throw new HttpError(503, "NOT_CONFIGURED", "viewer tokens are not configured");}
  const jti = crypto.randomUUID();
  const token = await issueSessionToken({
    userId: ctx.user.id,
    sessionId: jti,
    kid: "viewer",
    secret,
    now: ctx.now,
    ttlMs: VIEWER_TTL_MS,
  });
  await query(
    ctx.deps.query,
    "INSERT INTO browser_view_tokens (jti, user_id, expires_at) VALUES ($1, $2, $3)",
    [jti, ctx.user.id, new Date(ctx.now.getTime() + VIEWER_TTL_MS).toISOString()],
  );
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "browser.viewer_token",
    trigger: "bot_turn",
    step: "viewer_token.issue",
    actor: { kind: "bot_turn", userId: ctx.user.id, actAsUserId: ctx.user.id },
    args: {},
  });
  const path = `${BROWSER_VIEWER}?token=${encodeURIComponent(token)}`;
  const origin = (ctx.env.BROWSER_VIEWER_ORIGIN || "").replace(/\/$/, "");
  return data(200, { token, url: origin ? origin + path : path, expiresIn: 60 }, ctx.rid);
};

/** J-31: the public half. A token is valid once, for 60 seconds, then it is gone. */
export const consumeViewerToken = async (ctx: Ctx): Promise<Response> => {
  const secret = viewerSecret(ctx);
  if (!secret) {throw new HttpError(503, "NOT_CONFIGURED", "viewer tokens are not configured");}
  const token = ctx.url.searchParams.get("token") || "";
  const claims = await verifySessionToken(token, secret, ctx.now).catch(() => null);
  if (!claims || claims.kid !== "viewer") {
    throw new HttpError(403, "FORBIDDEN", "invalid or expired viewer token");
  }
  const consumed = await one(
    ctx.deps.query,
    "SELECT consume_browser_view_token($1, $2) AS user_id",
    [claims.sessionId, ctx.now.toISOString()],
  );
  if (!consumed || consumed.user_id === null || String(consumed.user_id) !== claims.userId) {
    throw new HttpError(403, "FORBIDDEN", "invalid or expired viewer token");
  }
  const liveView = await browserWorkerLiveView(ctx.env, claims.userId, ctx.deps.fetch);
  if (!liveView) {throw new HttpError(503, "NOT_CONFIGURED", "live view is not configured");}
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "browser.live_view",
    trigger: "user",
    step: "viewer_token.consume",
    actor: { kind: "user", userId: claims.userId },
    args: {},
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: liveView,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
};

export const isBrowserInternal = (path: string): boolean =>
  path === BROWSER_ACTIONS || path === BROWSER_USAGE || path === BROWSER_VIEWER_TOKEN;

export const dispatchBrowserInternal = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method !== "POST") {return null;}
  if (path === BROWSER_ACTIONS) {return recordBrowserAction(ctx);}
  if (path === BROWSER_USAGE) {return recordBrowserUsage(ctx);}
  if (path === BROWSER_VIEWER_TOKEN) {return issueViewerToken(ctx);}
  return null;
};

export const dispatchBrowserPublic = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (ctx.request.method === "GET" && path === BROWSER_VIEWER) {return consumeViewerToken(ctx);}
  return null;
};

export const isBrowserViewer = (method: string, path: string): boolean =>
  method === "GET" && path === BROWSER_VIEWER;
