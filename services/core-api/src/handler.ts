import { actAs, releaseApproval, userForActAs } from "./internal-auth.ts";
import { HttpError, clientIp, errorOf, errorResponse, rateLimited, requestIdOf, traceIdOf } from "./http.ts";
import { allow, ipLimitKey, USER_LEASE } from "./ratelimit.ts";
import { repeatableSignIn } from "./routes/sign-in-repeat.ts";
import { runTossRenewals } from "./routes/toss-billing.ts";
import { withApprovalAnswerKey } from "./routes/conversation-approvals.ts";
import { PDF_CHECK, answerPdfCheck } from "./pdf-check.ts";
import { PICTURE_MASK, answerPictureMask } from "./picture-check.ts";
import { CODE_ACTIONS, dispatchCodeActions } from "./routes/code-actions.ts";
import { CODE_SESSIONS, dispatchCodeEvidence } from "./routes/code-evidence.ts";
import { CODE_NOTIFICATION, dispatchCodeNotification } from "./routes/code-notifications.ts";
import { CODE_RUNS, dispatchCodeRuns } from "./routes/code-runs.ts";
import { requestIngest } from "./routes/internal-ingest.ts";
import { dispatchSignupReviews } from "./routes/signup-reviews.ts";
import { dispatchNotificationJobs } from "./routes/notification-jobs.ts";
import { dispatchMemoryJobs } from "./routes/memory-jobs.ts";
import { receiveInboundEmail } from "./routes/inbound-email.ts";
import { renewCalendarWatches } from "./routes/calendar-webhook.ts";
import { dispatchVaultInternal, isVaultInternal, skipsIdempotency } from "./routes/vault.ts";
import { dispatchBrowserInternal, isBrowserInternal } from "./routes/browser.ts";
import { termsValid } from "./terms-versions.ts";
import type { CoreEnv, Ctx, Deps, UserRow } from "./types.ts";
import { logRefusal, observabilityConfig, reportError } from "./observability.ts";
import { giveRefreshCookie, takeRefreshCookie } from "./web-session.ts";
import { isPublic, isGuestRead, termsOpen } from "./routes/open-paths.ts";
import { idempotent } from "./idempotency-answers.ts";
import { dispatch } from "./dispatch.ts";
import { rememberDevice } from "./device.ts";
import { resolveUser } from "./routes/auth-session.ts";
import { takesPictures } from "./routes/images.ts";

const SERVICE = "core-api";
const GUEST_ID = "00000000-0000-0000-0000-000000000000";

const guestUser = (): UserRow => ({ ...anonymous(), id: GUEST_ID });

export type { CoreEnv, Deps };

export async function handle(request: Request, env: CoreEnv, deps: Deps): Promise<Response> {
  const web = await takeRefreshCookie(request);
  const rid = requestIdOf(web);
  const response = await giveRefreshCookie(web, await route(web, env, deps, rid));
  return withTraceHeader(response, traceIdOf(web) || response.headers.get("x-request-id") || rid);
}

const withTraceHeader = (response: Response, traceId: string): Response => {
  if (!traceId || response.headers.has("x-trace-id")) {return response;}
  try {
    response.headers.set("x-trace-id", traceId);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("x-trace-id", traceId);
    const body = response.status === 204 || response.status === 205 || response.status === 304 ? null : response.body;
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  }
};

async function route(request: Request, env: CoreEnv, deps: Deps, rid: string): Promise<Response> {
  let url: URL;
  try { url = new URL(request.url); } catch {
    return errorResponse(400, "VALIDATION_ERROR", "invalid url", rid);
  }
  const path = url.pathname;
  const now = (deps.now ?? (() => new Date()))();
  try {
    const authz = request.headers.get("authorization") || "";
    if (request.method === "POST" && path.startsWith("/api/v1/internal/notifications/")) {
      const ctx = base(request, env, deps, rid, url, now, anonymous());
      const job = await dispatchNotificationJobs(ctx, path);
      if (job) {return job;}
    }
    if (request.method === "POST" && path === "/api/v1/internal/email/inbound") {
      return await receiveInboundEmail(base(request, env, deps, rid, url, now, anonymous()));
    }
    if (request.method === "POST" && path === "/api/v1/internal/memory-tidy/run") {
      const tidy = await dispatchMemoryJobs(base(request, env, deps, rid, url, now, anonymous()), path);
      if (tidy) {return tidy;}
    }
    if (request.method === "POST" && path === "/api/v1/internal/billing/toss-renew") {
      return await runTossRenewals(base(request, env, deps, rid, url, now, anonymous()));
    }
    if (request.method === "POST" && path === "/api/v1/internal/calendar-watch/renew") {
      return await renewCalendarWatches(base(request, env, deps, rid, url, now, anonymous()));
    }
    if (request.method === "POST" && path === "/api/v1/internal/ingest") {
      return await requestIngest(base(request, env, deps, rid, url, now, anonymous()));
    }
    if (request.method === "POST" && path.startsWith("/api/v1/internal/signup-reviews/")) {
      const review = await dispatchSignupReviews(base(request, env, deps, rid, url, now, anonymous()), path);
      if (review) {return review;}
    }
    // Code run routes hand out a model key and a repository token: code-api only, never a user's bearer token.
    if (path === CODE_RUNS || path.startsWith(CODE_RUNS + "/")) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const ctx = base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner));
      return (await dispatchCodeRuns(ctx, path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    if (request.method === "POST" && path === PDF_CHECK) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      return await answerPdfCheck(base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner)));
    }
    if (request.method === "POST" && path === PICTURE_MASK) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      return await answerPictureMask(base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner)));
    }
    if (path === CODE_NOTIFICATION) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const ctx = base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner));
      return (await dispatchCodeNotification(ctx, path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    // A published Code project becomes a career evidence draft, and a card in the session's bot thread.
    if (path.startsWith(CODE_SESSIONS + "/")) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const ctx = base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner));
      return (await dispatchCodeEvidence(ctx, path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    // Code actions act on GitHub with the user's or the app's token: code-api only, like the run routes.
    if (path.startsWith(CODE_ACTIONS + "/")) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const ctx = base(request, env, deps, rid, url, now, await userForActAs(deps.query, runner));
      return (await dispatchCodeActions(ctx, path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    // Vault routes hand a secret to the AI's browser step: act-as only, and never through the idempotency store.
    if (isVaultInternal(path)) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const user = await userForActAs(deps.query, runner);
      if (!(await allow(deps.query, "user", user.id, 600, now.getTime(), USER_LEASE))) {
        return errorOf(rateLimited(now.getTime()), rid);
      }
      return (await dispatchVaultInternal(base(request, env, deps, rid, url, now, user), path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    // Browser worker: the action log and the live-view token are act-as only, like the vault.
    if (isBrowserInternal(path)) {
      const runner = await actAs(request, env, deps.query);
      if (!runner) {return errorResponse(401, "UNAUTHENTICATED", "unauthenticated", rid);}
      const user = await userForActAs(deps.query, runner);
      if (!(await allow(deps.query, "user", user.id, 600, now.getTime(), USER_LEASE))) {
        return errorOf(rateLimited(now.getTime()), rid);
      }
      return (await dispatchBrowserInternal(base(request, env, deps, rid, url, now, user), path)) ?? errorResponse(404, "NOT_FOUND", "resource not found", rid);
    }
    const acted = await actAs(request, env, deps.query);
    if (acted) {
      // A card goes back only when the write it approved surely did not happen: a refusal before the
      // route ran, or a 4xx the route answered (it validates before writing, and its transaction
      // rolls back). A 5xx or a crash may come after a commit, so the card stays spent.
      let user: UserRow;
      try {
        user = await userForActAs(deps.query, acted);
      } catch (error) {
        await releaseApproval(deps.query, acted);
        throw error;
      }
      if (!(await allow(deps.query, "user", user.id, 600, now.getTime(), USER_LEASE))) {
        await releaseApproval(deps.query, acted);
        return errorOf(rateLimited(now.getTime()), rid);
      }
      const ctx = base(request, env, deps, rid, url, now, user);
      const res = request.method !== "POST" || path.endsWith("/stream") ? await dispatch(ctx, path)
        // The idempotency record failed: the route did not run, so nothing was written.
        : await idempotent(ctx, path, dispatch, false, () => releaseApproval(deps.query, acted));
      if (res.status >= 400 && res.status < 500) {await releaseApproval(deps.query, acted);}
      return res;
    }
    if (isPublic(request.method, path, authz)) {
      const user = isGuestRead(request.method, path) ? guestUser() : anonymous();
      const ctx = base(request, env, deps, rid, url, now, user);
      // A repeated sign-in request is answered before any limit; a new one is limited as every public call.
      return await repeatableSignIn(ctx, path, async (inner) => {
        if (!(await allow(deps.query, "ip", await ipLimitKey(env.AI_SHARED_SECRET, clientIp(request)), 60, now.getTime()))) {
          return errorOf(rateLimited(now.getTime()), rid);
        }
        return dispatch(inner, path);
      });
    }
    if (!authz.startsWith("Bearer ")) {
      return errorResponse(401, "UNAUTHENTICATED", "missing bearer token", rid);
    }
    const user = await resolveUser(base(request, env, deps, rid, url, now, anonymous()), authz.slice(7));
    if (!termsValid(user.termsVersion ?? null, env, now) && !termsOpen(request.method, path)) {
      return errorResponse(403, "TERMS_REQUIRED", "terms and age confirmation are required", rid);
    }
    if (!(await allow(deps.query, "user", user.id, 600, now.getTime(), USER_LEASE))) {
      return errorOf(rateLimited(now.getTime()), rid);
    }
    const ctx = base(request, env, deps, rid, url, now, await rememberDevice(base(request, env, deps, rid, url, now, anonymous()), user));
    // The secret save holds the secret in its body: no body hash, no stored response. requestId dedupes it.
    // A refused picture goes to its route without the idempotency record, which would read the body first.
    const refusedPicture = path === "/api/v1/uploads/images" && !takesPictures(env, now);
    if (request.method !== "POST" || path.endsWith("/stream") || skipsIdempotency(request.method, path) || refusedPicture) {return await dispatch(ctx, path);}
    return await idempotent(await withApprovalAnswerKey(ctx, path), path);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) {return errorOf(error, rid);}
    const config = observabilityConfig(env, SERVICE);
    const traceId = traceIdOf(request) || rid;
    // A named refusal (an outside service, a missing setting) gets a line. INTERNAL and the unexpected are reported.
    if (error instanceof HttpError && error.code !== "INTERNAL") {
      logRefusal(error, config, request, rid, deps.waitUntil, traceId);
    } else {
      reportError(error, config, request, rid, { capture: deps.capture, waitUntil: deps.waitUntil }, traceId);
    }
    return error instanceof HttpError ? errorOf(error, rid) : errorResponse(500, "INTERNAL", "internal error", rid);
  }
}

function anonymous(): UserRow {
  return {
    id: "", displayName: "", locale: "ko", email: "", provider: "", plan: "FREE", subscriptionStatus: "NONE",
    stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null, termsVersion: null,
  };
}

function base(request: Request, env: CoreEnv, deps: Deps, rid: string, url: URL, now: Date, user: UserRow): Ctx {
  return { request, env, deps, rid, traceId: traceIdOf(request) || rid, url, now, user };
}
