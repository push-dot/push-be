import { dispatchCodeKeys } from "./code-keys.ts";
import { HttpError, data, errorResponse } from "./http.ts";
import { deleteAccount, exchange, logout, refresh } from "./routes/auth.ts";
import { oauthCallback, oauthStart } from "./routes/auth-oauth.ts";
import { dispatchAppleAuth } from "./routes/apple-auth.ts";
import { dispatchEmailAuth } from "./routes/email-auth.ts";
import { signupByInvite } from "./routes/invite-signup.ts";
import { dispatchPhoneAuth } from "./routes/phone-auth.ts";
import { refuseSwitchedOff } from "./switches.ts";
import { dispatchCompanyVerification } from "./routes/company-verification.ts";
import { getCodeLimits } from "./code-limits.ts";
import { dispatchContact } from "./routes/contact.ts";
import { dispatchToss } from "./routes/toss-billing.ts";
import { billingStatus, ledger } from "./routes/billing.ts";
import { appleWebhook, googleWebhook, verifyIap } from "./routes/iap.ts";
import { createEvent, deleteEvent, listEvents, patchEvent } from "./routes/calendar.ts";
import { archiveConversation, createConversation, deleteConversation, patchConversation } from "./routes/conversations.ts";
import { resolveApproval } from "./routes/conversation-approvals.ts";
import { getArtifact, postAttachment } from "./routes/conversation-files.ts";
import { postMessage } from "./routes/conversation-messages.ts";
import { listUsage, usageSummary } from "./routes/usage.ts";
import { createJob, getJob, listAnalyses, listJobs, patchJob } from "./routes/jobs.ts";
import { enqueueDocumentGenerate, enqueueFit, getQueueJob } from "./routes/job-status.ts";
import { dispatchSources } from "./routes/sources.ts";
import { dispatchImages } from "./routes/images.ts";
import { dispatchEvidence } from "./routes/evidence.ts";
import { dispatchExperiments } from "./routes/experiments.ts";
import { dispatchInterviews } from "./routes/interviews.ts";
import { dispatchProjects } from "./routes/projects.ts";
import { dispatchIntegrations } from "./routes/integrations.ts";
import { dispatchCodeSessions } from "./routes/code-sessions.ts";
import { dispatchGithub } from "./routes/github.ts";
import { dispatchDocuments } from "./routes/documents.ts";
import { dispatchApplications } from "./routes/applications.ts";
import { dispatchCompanies } from "./routes/companies.ts";
import { dispatchConnectionConsents } from "./routes/connection-consents.ts";
import { dispatchConsents } from "./routes/consents.ts";
import { dispatchEmailAliases } from "./routes/inbound-email.ts";
import { dispatchCalendarWebhook } from "./routes/calendar-webhook.ts";
import { dispatchDrive } from "./routes/drive.ts";
import { dispatchNotion } from "./routes/notion.ts";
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
import { dispatchVault } from "./routes/vault.ts";
import { dispatchBrowserPublic } from "./routes/browser.ts";
import { langOf } from "./reply-lang.ts";
import { legalDocuments } from "./terms-versions.ts";
import type { Ctx } from "./types.ts";
import { storableCtx } from "./storable.ts";
import { LEGAL_PATH } from "./routes/open-paths.ts";

const PAYMENT_PATHS = new Set([
  "/api/v1/billing/iap/verify",
  "/api/v1/billing/toss/billing-auth", "/api/v1/billing/toss/billing-confirm", "/api/v1/billing/toss/topup",
  "/api/v1/billing/toss/topup-confirm", "/api/v1/billing/toss/cancel",
]);

export async function dispatch(received: Ctx, path: string): Promise<Response> {
  const ctx = await storableCtx(received, path);
  const method = ctx.request.method;
  if (method === "GET" && path === LEGAL_PATH) {return data(200, legalDocuments(ctx.env, ctx.now, langOf(ctx.request.headers.get("accept-language"), null)), ctx.rid);}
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
  if (method === "POST" && path === "/api/v1/auth/email/signup/invite") {return signupByInvite(ctx);}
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
