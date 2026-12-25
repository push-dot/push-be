import { isUnique, one, query } from "./db.ts";
import { actAs, releaseApproval, userForActAs } from "./internal-auth.ts";
import { dispatchCodeKeys } from "./code-keys.ts";
import { HttpError, clientIp, data, errorOf, errorResponse, parseUuid, rateLimited, requestIdOf, traceIdOf } from "./http.ts";
import { allow, ipLimitKey, USER_LEASE } from "./ratelimit.ts";
import { deleteAccount, exchange, logout, refresh, resolveUser } from "./routes/auth.ts";
import { oauthCallback, oauthStart } from "./routes/auth-oauth.ts";
import { dispatchAppleAuth } from "./routes/apple-auth.ts";
import { dispatchEmailAuth } from "./routes/email-auth.ts";
import { dispatchPhoneAuth } from "./routes/phone-auth.ts";
import { repeatableSignIn } from "./routes/sign-in-repeat.ts";
import { refuseSwitchedOff } from "./switches.ts";
import { dispatchCompanyVerification } from "./routes/company-verification.ts";
import { getCodeLimits } from "./code-limits.ts";
import { dispatchContact } from "./routes/contact.ts";
import { dispatchToss, runTossRenewals } from "./routes/toss-billing.ts";
import { appleWebhook, billingStatus, googleWebhook, ledger, verifyIap } from "./routes/billing.ts";
import { createEvent, deleteEvent, listEvents, patchEvent } from "./routes/calendar.ts";
import { archiveConversation, createConversation, deleteConversation, patchConversation } from "./routes/conversations.ts";
import { resolveApproval, withApprovalAnswerKey } from "./routes/conversation-approvals.ts";
import { getArtifact, postAttachment } from "./routes/conversation-files.ts";
import { postMessage } from "./routes/conversation-messages.ts";
import { listUsage, usageSummary } from "./routes/usage.ts";
import { createJob, getJob, listAnalyses, listJobs, patchJob } from "./routes/jobs.ts";
import { enqueueDocumentGenerate, enqueueFit, getQueueJob } from "./routes/job-status.ts";
import { SOURCE_UPLOAD_BODY_CAP, dispatchSources } from "./routes/sources.ts";
import { dispatchImages, isImageRead } from "./routes/images.ts";
import { PDF_CHECK, answerPdfCheck } from "./pdf-check.ts";
import { isMultipart, rawUploadFingerprint, readCapped } from "./upload-body.ts";
import { dispatchEvidence } from "./routes/evidence.ts";
import { dispatchExperiments } from "./routes/experiments.ts";
import { dispatchInterviews } from "./routes/interviews.ts";
import { dispatchProjects } from "./routes/projects.ts";
import { dispatchIntegrations, isGoogleCallback } from "./routes/integrations.ts";
import { CODE_ACTIONS, dispatchCodeActions } from "./routes/code-actions.ts";
import { CODE_SESSIONS, dispatchCodeEvidence } from "./routes/code-evidence.ts";
import { CODE_NOTIFICATION, dispatchCodeNotification } from "./routes/code-notifications.ts";
import { CODE_RUNS, dispatchCodeRuns } from "./routes/code-runs.ts";
import { dispatchCodeSessions } from "./routes/code-sessions.ts";
import { dispatchGithub, isGithubCallback } from "./routes/github.ts";
import { isGithubWebhook } from "./routes/github-webhook.ts";
import { dispatchDocuments } from "./routes/documents.ts";
import { dispatchApplications } from "./routes/applications.ts";
import { dispatchCompanies } from "./routes/companies.ts";
import { dispatchConnectionConsents } from "./routes/connection-consents.ts";
import { dispatchConsents } from "./routes/consents.ts";
import { requestIngest } from "./routes/internal-ingest.ts";
import { dispatchSignupReviews } from "./routes/signup-reviews.ts";
import { dispatchNotificationJobs } from "./routes/notification-jobs.ts";
import { dispatchMemoryJobs } from "./routes/memory-jobs.ts";
import { dispatchEmailAliases, receiveInboundEmail } from "./routes/inbound-email.ts";
import { dispatchCalendarWebhook, isCalendarWebhook, renewCalendarWatches } from "./routes/calendar-webhook.ts";
import { dispatchDrive, isDriveCallback } from "./routes/drive.ts";
import { dispatchNotion, isNotionCallback } from "./routes/notion.ts";
import { dispatchMe } from "./routes/me.ts";
import { dispatchMemories } from "./routes/memories.ts";
import { dispatchCheckFeedback, dispatchSuggestionOutcomes } from "./routes/check-feedback.ts";
import { dispatchBlocks } from "./routes/blocks.ts";
import { dispatchCrashReports } from "./routes/crash-reports.ts";
import { dispatchMessageReports } from "./routes/message-reports.ts";
import { dispatchContentReports } from "./routes/content-reports.ts";
import { dispatchOffers } from "./routes/offers.ts";
import { dispatchPostings } from "./routes/postings.ts";
import { dispatchPosts } from "./routes/posts.ts";
import { dispatchProfiles } from "./routes/profiles.ts";
import { dispatchSearch } from "./routes/search.ts";
import { dispatchBotApprovals } from "./routes/bot-approvals.ts";
import { dispatchBotChat } from "./routes/bot-chat.ts";
import { dispatchAgenda } from "./routes/agenda.ts";
import { dispatchRoutines } from "./routes/routines.ts";
import { dispatchBots } from "./routes/bots.ts";
import { dispatchMaterials } from "./routes/materials.ts";
import { dispatchBotAccess } from "./routes/bot-access.ts";
import { dispatchVault, dispatchVaultInternal, isVaultInternal, skipsIdempotency } from "./routes/vault.ts";
import { dispatchBrowserInternal, dispatchBrowserPublic, isBrowserInternal, isBrowserViewer } from "./routes/browser.ts";
import { legalDocuments, termsValid } from "./terms-versions.ts";
import type { CoreEnv, Ctx, Deps, UserRow } from "./types.ts";
import { observabilityConfig, reportError } from "./observability.ts";
import { giveRefreshCookie, takeRefreshCookie } from "./web-session.ts";
import { storableCtx } from "./storable.ts";
import { errorForLog } from "./error-log.ts";

const SERVICE = "core-api";

const PAYMENT_PATHS = new Set([
  "/api/v1/billing/iap/verify",
  "/api/v1/billing/toss/billing-auth", "/api/v1/billing/toss/billing-confirm", "/api/v1/billing/toss/topup",
  "/api/v1/billing/toss/topup-confirm", "/api/v1/billing/toss/cancel",
]);

const PUBLIC = new Set([
  "/api/v1/auth/exchange",
  "/api/v1/auth/refresh",
  "/api/v1/auth/logout",
  "/api/v1/billing/webhook/app-store",
  "/api/v1/billing/webhook/google-play",
]);
const EMAIL_PUBLIC = new Set([
  "/api/v1/auth/email/signup",
  "/api/v1/auth/email/verify",
  "/api/v1/auth/email/signup/code",
  "/api/v1/auth/email/signup/business",
  "/api/v1/auth/email/signup/phone/send",
  "/api/v1/auth/email/signup/phone",
  "/api/v1/auth/email/login",
  "/api/v1/auth/email/password-reset",
  "/api/v1/auth/email/password-reset/confirm",
]);
const PHONE_PUBLIC = new Set([
  "/api/v1/auth/phone/send",
  "/api/v1/auth/phone/verify",
]);
const LEGAL_PATH = "/api/v1/legal";
const PENDING_MS = 5 * 60 * 1000;
const GUEST_ID = "00000000-0000-0000-0000-000000000000";
const POSTING_UUID = /^\/api\/v1\/postings\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPLICANT_COUNTS = /^\/api\/v1\/postings\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/applicant-counts$/i;

const isGuestRead = (method: string, path: string): boolean => {
  if (method !== "GET") {return false;}
  return path === "/api/v1/postings"
    || path === "/api/v1/postings/locations"
    || path === "/api/v1/postings/facets"
    || path === "/api/v1/skills"
    || path === "/api/v1/search"
    || path === "/api/v1/search/counts"
    || path === "/api/v1/search/trending"
    || POSTING_UUID.test(path)
    || APPLICANT_COUNTS.test(path);
};

const TERMS_OPEN = new Set([
  "GET /api/v1/me",
  "DELETE /api/v1/me",
  "GET /api/v1/me/consents",
  "PUT /api/v1/me/consents",
  "PUT /api/v1/me/consents/terms",
]);

// The terms screen, account deletion, and sign-out must work before the terms are accepted.
const termsOpen = (method: string, path: string): boolean =>
  TERMS_OPEN.has(`${method} ${path}`) || path.startsWith("/api/v1/auth/");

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
      let routed = false;
      const route = (c: Ctx, p: string): Promise<Response> => {
        routed = true;
        return dispatch(c, p);
      };
      const res = request.method !== "POST" || path.endsWith("/stream") ? await route(ctx, path) : await idempotent(ctx, path, route);
      // A 5xx before the route ran (the idempotency record failed) wrote nothing either.
      if ((res.status >= 400 && res.status < 500) || (res.status >= 500 && !routed)) {await releaseApproval(deps.query, acted);}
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
    const ctx = base(request, env, deps, rid, url, now, user);
    // The secret save holds the secret in its body: no body hash, no stored response. requestId dedupes it.
    if (request.method !== "POST" || path.endsWith("/stream") || skipsIdempotency(request.method, path)) {return await dispatch(ctx, path);}
    return await idempotent(await withApprovalAnswerKey(ctx, path), path);
  } catch (error) {
    if (error instanceof HttpError) {return errorOf(error, rid);}
    reportError(error, observabilityConfig(env, SERVICE), request, rid,
      { capture: deps.capture, waitUntil: deps.waitUntil }, traceIdOf(request) || rid);
    return errorResponse(500, "INTERNAL", "internal error", rid);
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

function isPublic(method: string, path: string, authorization = ""): boolean {
  if (PUBLIC.has(path)) {return true;}
  if (method === "POST" && EMAIL_PUBLIC.has(path)) {return true;}
  if (method === "POST" && PHONE_PUBLIC.has(path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/auth\/email\/password-reset\/[^/]+$/.test(path)) {return true;}
  if (method === "POST" && (path === "/api/v1/auth/apple/callback" || path === "/api/v1/auth/apple/native")) {return true;}
  if (method === "GET" && /^\/api\/v1\/auth\/[^/]+\/(start|callback)$/.test(path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/companies\/invites\/[^/]+$/.test(path)) {return true;}
  if (method === "GET" && path === LEGAL_PATH) {return true;}
  if (isImageRead(method, path)) {return true;}
  if (isGoogleCallback(method, path)) {return true;}
  if (isNotionCallback(method, path)) {return true;}
  if (isDriveCallback(method, path)) {return true;}
  if (isGithubCallback(method, path) || isGithubWebhook(method, path)) {return true;}
  if (isCalendarWebhook(method, path)) {return true;}
  if (method === "GET" && /^\/api\/v1\/documents\/shared\/[^/]+$/.test(path)) {return true;}
  // J-31: the viewer URL is a one-time token, so it authenticates itself.
  if (isBrowserViewer(method, path)) {return true;}
  return authorization === "" && isGuestRead(method, path);
}

export async function dispatch(received: Ctx, path: string): Promise<Response> {
  const ctx = await storableCtx(received, path);
  const method = ctx.request.method;
  if (method === "GET" && path === LEGAL_PATH) {return data(200, legalDocuments(ctx.env, ctx.now), ctx.rid);}
  refuseSwitchedOff(ctx, method, path);
  const authProvider = path.match(/^\/api\/v1\/auth\/([^/]+)\/(start|callback)$/);
  if (method === "GET" && authProvider?.[2] === "start") {return oauthStart(ctx);}
  if (method === "GET" && authProvider?.[2] === "callback") {
    if (authProvider[1] === "apple") {throw new HttpError(400, "VALIDATION_ERROR", "apple callback is POST form_post");}
    return oauthCallback(ctx);
  }
  if (method === "POST" && path === "/api/v1/auth/exchange") {return exchange(ctx);}
  if (method === "POST" && path === "/api/v1/auth/refresh") {return refresh(ctx);}
  if (method === "POST" && path === "/api/v1/auth/logout") {return logout(ctx);}
  if (method === "DELETE" && path === "/api/v1/me") {return deleteAccount(ctx);}
  const emailed = await dispatchEmailAuth(ctx, path);
  if (emailed) {return emailed;}
  const phoned = await dispatchPhoneAuth(ctx, path);
  if (phoned) {return phoned;}
  const appled = await dispatchAppleAuth(ctx, path);
  if (appled) {return appled;}
  const contact = await dispatchContact(ctx, path);
  if (contact) {return contact;}
  const company = await dispatchCompanyVerification(ctx, path);
  if (company) {return company;}

  const botAccess = await dispatchBotAccess(ctx, path);
  if (botAccess) {return botAccess;}

  if (method === "POST" && path === "/api/v1/conversations") {return createConversation(ctx);}
  const conv = path.match(/^\/api\/v1\/conversations\/([^/]+)$/);
  if (method === "PATCH" && conv) {return patchConversation(ctx, conv[1]);}
  if (method === "DELETE" && conv) {return deleteConversation(ctx, conv[1]);}
  const archive = path.match(/^\/api\/v1\/conversations\/([^/]+)\/archive$/);
  if (method === "POST" && archive) {return archiveConversation(ctx, archive[1]);}
  const unarchive = path.match(/^\/api\/v1\/conversations\/([^/]+)\/unarchive$/);
  if (method === "POST" && unarchive) {return archiveConversation(ctx, unarchive[1], false);}
  const message = path.match(/^\/api\/v1\/conversations\/([^/]+)\/messages(?:\/stream)?$/);
  if (method === "POST" && message) {return postMessage(ctx, message[1]);}
  const attachment = path.match(/^\/api\/v1\/conversations\/([^/]+)\/attachments$/);
  if (method === "POST" && attachment) {return postAttachment(ctx, attachment[1]);}
  const approval = path.match(/^\/api\/v1\/conversations\/([^/]+)\/approvals\/([^/]+)$/);
  if (method === "POST" && approval) {return resolveApproval(ctx, approval[1], approval[2]);}
  const artifact = path.match(/^\/api\/v1\/conversations\/([^/]+)\/artifacts\/([^/]+)$/);
  if (method === "GET" && artifact) {return getArtifact(ctx, artifact[1], artifact[2]);}

  // 약관 4조·11조7항: no payment is taken until PAYMENTS_ENABLED=1 (off in production until 사업자등록).
  if (method === "POST" && PAYMENT_PATHS.has(path) && ctx.env.PAYMENTS_ENABLED !== "1") {
    throw new HttpError(503, "PAYMENTS_DISABLED", "payments are not open yet");
  }
  if (method === "GET" && path === "/api/v1/billing") {return billingStatus(ctx);}
  const toss = await dispatchToss(ctx, path);
  if (toss) {return toss;}
  if (method === "POST" && path === "/api/v1/billing/iap/verify") {return verifyIap(ctx);}
  if (method === "GET" && path === "/api/v1/billing/ledger") {return ledger(ctx);}
  if (method === "POST" && path === "/api/v1/billing/webhook/app-store") {return appleWebhook(ctx);}
  if (method === "POST" && path === "/api/v1/billing/webhook/google-play") {return googleWebhook(ctx);}

  if (method === "GET" && path === "/api/v1/me/code-limits") {return getCodeLimits(ctx);}
  const codeKeys = await dispatchCodeKeys(ctx, path);
  if (codeKeys) {return codeKeys;}
  if (method === "GET" && path === "/api/v1/ai/usage/summary") {return usageSummary(ctx);}
  if (method === "GET" && path === "/api/v1/ai/usage") {return listUsage(ctx);}
  const queueJob = path.match(/^\/api\/v1\/ai\/jobs\/([^/]+)$/);
  if (method === "GET" && queueJob) {return getQueueJob(ctx, queueJob[1]);}
  const generate = path.match(/^\/api\/v1\/documents\/([^/]+)\/generate$/);
  if (method === "POST" && generate) {return enqueueDocumentGenerate(ctx, generate[1]);}
  const fit = path.match(/^\/api\/v1\/postings\/([^/]+)\/fit$/);
  if (method === "POST" && fit) {return enqueueFit(ctx, fit[1]);}

  if (method === "GET" && path === "/api/v1/jobs") {return listJobs(ctx);}
  if (method === "POST" && path === "/api/v1/jobs") {return createJob(ctx);}
  const analyses = path.match(/^\/api\/v1\/jobs\/([^/]+)\/analyses$/);
  if (method === "GET" && analyses) {return listAnalyses(ctx, analyses[1]);}
  const job = path.match(/^\/api\/v1\/jobs\/([^/]+)$/);
  if (method === "GET" && job) {return getJob(ctx, job[1]);}
  if (method === "PATCH" && job) {return patchJob(ctx, job[1]);}

  const postings = await dispatchPostings(ctx, path);
  if (postings) {return postings;}
  const search = await dispatchSearch(ctx, path);
  if (search) {return search;}
  const botApprovals = await dispatchBotApprovals(ctx, path);
  if (botApprovals) {return botApprovals;}
  const botChat = await dispatchBotChat(ctx, path);
  if (botChat) {return botChat;}
  const routines = await dispatchRoutines(ctx, path);
  if (routines) {return routines;}
  const agenda = await dispatchAgenda(ctx, path);
  if (agenda) {return agenda;}
  const bots = await dispatchBots(ctx, path);
  if (bots) {return bots;}
  if (bots) {return bots;}
  const materials = await dispatchMaterials(ctx, path);
  if (materials) {return materials;}
  const profiles = await dispatchProfiles(ctx, path);
  if (profiles) {return profiles;}
  const offers = await dispatchOffers(ctx, path);
  if (offers) {return offers;}
  const blocks = await dispatchBlocks(ctx, path);
  if (blocks) {return blocks;}
  const messageReports = await dispatchMessageReports(ctx, path);
  if (messageReports) {return messageReports;}
  const contentReports = await dispatchContentReports(ctx, path);
  if (contentReports) {return contentReports;}
  const crashReports = await dispatchCrashReports(ctx, path);
  if (crashReports) {return crashReports;}
  const posts = await dispatchPosts(ctx, path);
  if (posts) {return posts;}
  const memories = await dispatchMemories(ctx, path);
  if (memories) {return memories;}
  const codeSession = await dispatchCodeSessions(ctx, path);
  if (codeSession) {return codeSession;}
  const feedback = await dispatchCheckFeedback(ctx, path);
  if (feedback) {return feedback;}
  const suggestionOutcomes = await dispatchSuggestionOutcomes(ctx, path);
  if (suggestionOutcomes) {return suggestionOutcomes;}
  const mine = await dispatchMe(ctx, path);
  if (mine) {return mine;}
  const companies = await dispatchCompanies(ctx, path);
  if (companies) {return companies;}

  if (method === "GET" && path === "/api/v1/calendar/events") {return listEvents(ctx);}
  if (method === "POST" && path === "/api/v1/calendar/events") {return createEvent(ctx);}
  const event = path.match(/^\/api\/v1\/calendar\/events\/([^/]+)$/);
  if (method === "PATCH" && event) {return patchEvent(ctx, event[1]);}
  if (method === "DELETE" && event) {return deleteEvent(ctx, event[1]);}

  const connectionConsent = await dispatchConnectionConsents(ctx, path);
  if (connectionConsent) {return connectionConsent;}
  const consents = await dispatchConsents(ctx, path);
  if (consents) {return consents;}

  const applications = await dispatchApplications(ctx, path);
  if (applications) {return applications;}
  const sources = await dispatchSources(ctx, path);
  if (sources) {return sources;}
  const images = await dispatchImages(ctx, path);
  if (images) {return images;}
  const evidence = await dispatchEvidence(ctx, path);
  if (evidence) {return evidence;}
  const experiments = await dispatchExperiments(ctx, path);
  if (experiments) {return experiments;}
  const interviews = await dispatchInterviews(ctx, path);
  if (interviews) {return interviews;}
  const projects = await dispatchProjects(ctx, path);
  if (projects) {return projects;}
  const github = await dispatchGithub(ctx, path);
  if (github) {return github;}
  const emailAliases = await dispatchEmailAliases(ctx, path);
  if (emailAliases) {return emailAliases;}
  const calendar = await dispatchCalendarWebhook(ctx, path);
  if (calendar) {return calendar;}
  const drive = await dispatchDrive(ctx, path);
  if (drive) {return drive;}
  const notion = await dispatchNotion(ctx, path);
  if (notion) {return notion;}
  const integrations = await dispatchIntegrations(ctx, path);
  if (integrations) {return integrations;}
  const browser = await dispatchBrowserPublic(ctx, path);
  if (browser) {return browser;}
  const vault = await dispatchVault(ctx, path);
  if (vault) {return vault;}
  const documents = await dispatchDocuments(ctx, path);
  if (documents) {return documents;}

  return errorResponse(404, "NOT_FOUND", "resource not found", ctx.rid);
}

async function idempotent(ctx: Ctx, path: string, route: (ctx: Ctx, path: string) => Promise<Response> = dispatch): Promise<Response> {
  const key = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  if (!key) {
    return errorResponse(400, "VALIDATION_ERROR", "must be a UUID", ctx.rid, { field: "Idempotency-Key" });
  }
  const requestBytes = path === "/api/v1/sources"
    ? await readCapped(ctx.request, SOURCE_UPLOAD_BODY_CAP)
    : new Uint8Array(await ctx.request.arrayBuffer());
  const requestHash = path === "/api/v1/sources" && !isMultipart(ctx.request)
    ? await sha256Bytes(rawUploadFingerprint(ctx.request, await sha256Bytes(requestBytes)))
    : await sha256Bytes(requestBytes);
  const live: Ctx = {
    ...ctx,
    request: new Request(ctx.request.url, {
      method: ctx.request.method,
      headers: ctx.request.headers,
      body: requestBytes.slice(),
      signal: ctx.request.signal,
    }),
  };
  const id = crypto.randomUUID();
  let inserted = false;
  try {
    const row = await one(ctx.deps.query,
      "INSERT INTO idempotency_keys (id, user_id, method, path, key, request_hash, created_at) VALUES ($1,$2,'POST',$3,$4,$5,$6) ON CONFLICT (user_id, method, path, key) DO NOTHING RETURNING id",
      [id, ctx.user.id, path, key, requestHash, ctx.now.toISOString()]);
    inserted = Boolean(row);
  } catch (error) {
    if (!isUnique(error)) {
      return errorResponse(500, "INTERNAL", "internal error", ctx.rid);
    }
  }
  if (!inserted) {
    const existing = await one(ctx.deps.query,
      "SELECT id, request_hash, response_status, response_body, response_headers, created_at FROM idempotency_keys WHERE user_id = $1 AND method = 'POST' AND path = $2 AND key = $3",
      [ctx.user.id, path, key]);
    if (!existing) {
      return errorResponse(500, "INTERNAL", "internal error", ctx.rid);
    }
    const pending = (existing.response_status === null || existing.response_status === undefined);
    const stale = pending && ctx.now.getTime() - Date.parse(String(existing.created_at)) > PENDING_MS;
    if (stale) {
      await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [String(existing.id)]);
      return idempotent(live, path, route);
    }
    if (String(existing.request_hash) !== requestHash || pending) {
      return errorResponse(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict", ctx.rid);
    }
    const headers = new Headers();
    const stored = parseHeaders(existing.response_headers);
    for (const [name, value] of stored) {headers.set(name, value);}
    if (![...headers.keys()].some((name) => name.toLowerCase() === "content-type")) {
      headers.set("content-type", "application/json; charset=utf-8");
    }
    const payload = bodyOf(existing.response_body);
    const status = Number(existing.response_status);
    if (status === 204 || status === 205 || status === 304) {
      return new Response(null, { status, headers });
    }
    const replay = typeof payload === "string" ? payload : new Uint8Array(payload);
    return new Response(replay, { status, headers });
  }
  let response: Response;
  try {
    response = await route(live, path);
  } catch (error) {
    await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [id]);
    if (error instanceof HttpError) {return errorOf(error, ctx.rid);}
    return errorResponse(500, "INTERNAL", "internal error", ctx.rid);
  }
  if (response.status < 200 || response.status >= 300) {
    await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [id]);
    return response;
  }
  if (response.status === 204 || response.status === 205 || response.status === 304) {
    await keepAnswer(ctx, id, response.status, new Uint8Array(), [...response.headers.entries()]);
    return new Response(null, { status: response.status, headers: response.headers });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  await keepAnswer(ctx, id, response.status, bytes, [...response.headers.entries()]);
  return new Response(bytes, { status: response.status, headers: response.headers });
}

/**
 * Stores the answer of a request that was carried out. A key left pending runs again after PENDING_MS, so
 * an answer that cannot be stored is replaced by a small refusal: the client still receives the result now,
 * and a later retry gets the conflict instead of doing the thing twice.
 */
async function keepAnswer(ctx: Ctx, id: string, status: number, body: Uint8Array, headers: Array<[string, string]>): Promise<void> {
  const write = (kept: number, bytes: Uint8Array, named: Array<[string, string]>) => query(ctx.deps.query,
    "UPDATE idempotency_keys SET response_status = $2, response_body = $3, response_headers = $4::jsonb WHERE id = $1",
    [id, kept, bytes, JSON.stringify(named)]);
  try {
    await write(status, body, headers);
    return;
  } catch {
    // Once more below: most failures of one statement pass.
  }
  try {
    await write(status, body, headers);
    return;
  } catch (error) {
    console.error(`idempotency answer not kept: ${errorForLog(error)}`);
  }
  const refusal = errorResponse(409, "IDEMPOTENCY_CONFLICT", "the request was carried out, its answer was not kept", ctx.rid);
  try {
    await write(refusal.status, new Uint8Array(await refusal.arrayBuffer()), [...refusal.headers.entries()]);
  } catch (error) {
    console.error(`idempotency key left open: ${errorForLog(error)}`);
  }
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const buf = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseHeaders(value: unknown): Array<[string, string]> {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw)) {return [];}
  return raw.filter((item: unknown): item is Array<unknown> => Array.isArray(item) && item.length >= 2).map((item): [string, string] => [String(item[0]), String(item[1])]);
}

function bodyOf(value: unknown): Uint8Array | string {
  if (value instanceof Uint8Array) {return value;}
  if (typeof value === "string") {
    if (value.startsWith(String.raw`\x`)) {
      const hex = value.slice(2);
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) {out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);}
      return out;
    }
    return value;
  }
  return "";
}
