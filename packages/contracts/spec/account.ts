import type { Route, Schema } from "./shared.ts";
import {
  get, head, post, put, del, ref, nullable, obj, closed, arr, str, int, bool, uuid, date, dateTime, any, enumOf,
  body, ok, okList, noContent, raw, pathParam,
} from "./shared.ts";

/** What a sign-in step says is open to the person, so the app does not have to ask. Left out when the server could not
 *  read it: ask GET /me/consents and GET /me/bot-access then. */
export const signedInState = {
  terms: { ...nullable(ref("ConsentTerms")), description: "Personal accounts: the terms of GET /me/consents. Null for a company account." },
  botAccess: { ...nullable(ref("BotAccess")), description: "Personal accounts: the answer of GET /me/bot-access. Null for a company account." },
};

export const profilePublic: Schema = { ...bool, description: "Counts only when this request makes a new personal account: whether its profile is public. An existing account is not changed." };

export const notModified: Schema = { description: "Not Modified (If-None-Match matched the ETag)" };
export const accepted =ok(obj({ accepted: { type: "boolean", const: true } }), "Accepted");
const messageReportBody = closed({
  messageId: uuid,
  botId: uuid,
  reason: enumOf("harmful", "wrong", "other"),
  note: { type: "string", maxLength: 500 },
}, ["messageId", "botId", "reason"]);
const contentReportBody = closed({
  targetType: enumOf("post", "comment", "user"),
  targetId: uuid,
  reason: enumOf("spam", "abuse", "sexual", "privacy", "impersonation", "other"),
  note: { type: "string", maxLength: 500 },
}, ["targetType", "targetId", "reason"]);
const crashReportBody = closed({
  appVersion: { type: "string", minLength: 1, maxLength: 32 },
  build: { type: "string", minLength: 1, maxLength: 32 },
  platform: enumOf("ios", "android"),
  osVersion: { type: "string", minLength: 1, maxLength: 64 },
  message: { type: "string", minLength: 1, maxLength: 2000 },
  stack: { type: "string", maxLength: 65_536, description: "At most 65536 UTF-8 bytes" },
  breadcrumbs: { type: "array", items: { type: "string", maxLength: 500 }, maxItems: 50 },
  occurredAt: dateTime,
}, ["appVersion", "build", "platform", "osVersion", "message", "occurredAt"]);
export const email: Schema ={ type: "string", format: "email" };
const imageTypes = ["image/jpeg", "image/jpg", "image/pjpeg", "image/png", "image/webp", "image/heic", "image/heif"];
const healthLive = raw(obj({
  status: enumOf("ok"),
  service: str,
  version: { type: "string", description: "Present when SENTRY_RELEASE is configured at deploy time." },
}, ["status", "service"]));

export const routes: Array<Route> = [
  get("gateway", "/health", {
    tag: "health",
    summary: "Unauthenticated liveness check (no rate limit or database)",
    auth: "public",
    responses: { 200: healthLive },
  }),
  head("gateway", "/health", {
    tag: "health",
    summary: "Unauthenticated liveness check (no body)",
    auth: "public",
    responses: { 200: { description: "OK" } },
  }),
  get("gateway", "/api/v1/health", {
    tag: "health",
    summary: "Unauthenticated liveness check (no rate limit or database)",
    auth: "public",
    responses: { 200: healthLive },
  }),
  head("gateway", "/api/v1/health", {
    tag: "health",
    summary: "Unauthenticated liveness check (no body)",
    auth: "public",
    responses: { 200: { description: "OK" } },
  }),
  get("gateway", "/healthz", {
    tag: "health",
    summary: "Liveness check",
    auth: "public",
    responses: { 200: ok(obj({ status: enumOf("ok") })) },
  }),
  get("gateway", "/api/v1/healthz", {
    tag: "health",
    summary: "Liveness check (rate limited per IP)",
    description: "429 RATE_LIMITED when the public per-IP bucket is full (default 60 per minute).",
    auth: "public",
    responses: { 200: ok(obj({ status: enumOf("ok") })) },
  }),
  get("core", "/api/v1/me/contact", {
    tag: "auth",
    summary: "Read the contact an employer sees",
    description: "Personal accounts only (403 FORBIDDEN otherwise). phone and email are set only after a code check; both are required by POST /postings/{id}/apply. loginEmail is the verified login email, or null, for the app to suggest.",
    responses: { 200: ok(ref("Contact")) },
  }),
  post("core", "/api/v1/me/contact/phone", {
    tag: "auth",
    summary: "Verify the contact phone",
    description: "Send the code with POST /auth/phone/send. Open before the terms are agreed, for the phone step; moveDocuments=true then answers 403 TERMS_REQUIRED before the code is looked at, so no attempt is taken and the code stays open. The number is checked against other accounts only after the code matches, so a wrong code never says whether a number is registered. 409 PHONE_TAKEN (details.conflict PHONE, details.provider phone, details.canMoveDocuments) when another personal account has the number. The code stays open, and the same code again with moveDocuments=true moves the number and its phone login to this account. canMoveDocuments true: that account logs in by phone only, so its live documents (latest version, no application) and files are copied here first. canMoveDocuments false: it has another login, so only the number moves and moved is {documents: 0, files: 0}. The other account keeps its own rows. Same 400/429 code errors as /auth/phone/verify. The answer also has terms and botAccess, read after the number is saved.",
    body: body(obj({
      phone: { type: "string", pattern: String.raw`^\+[1-9]\d{7,14}$` },
      code: { type: "string", pattern: String.raw`^\d{6}$` },
      moveDocuments: bool,
    }, ["phone", "code"])),
    responses: { 200: ok(obj({ phone: str, moved: obj({ documents: int, files: int }), ...signedInState }, ["phone"])) },
  }),
  put("core", "/api/v1/me/contact/country", {
    tag: "auth",
    summary: "Store the country of the person",
    description: "For a person outside Korea, who gives no phone number. Needs an agreement to terms 1.5 or its effective day (403 TERMS_REQUIRED otherwise), and an Apple or Google login (403 PHONE_REQUIRED otherwise). While 1.5 is not published it is 403 PHONE_REQUIRED for everybody and nothing is stored. With a country other than KR, phoneVerified of GET /me/bot-access is true without a phone. KR is stored and the phone stays needed. The answer also has terms and botAccess, read after the country is saved. 400 VALIDATION_ERROR for anything but an ISO 3166 code. Personal accounts only (403 FORBIDDEN).",
    body: body(closed({ country: { type: "string", pattern: "^[A-Z]{2}$" } }, ["country"])),
    responses: { 200: ok(obj({ country: str, ...signedInState }, ["country"])) },
  }),
  post("core", "/api/v1/me/contact/email/send", {
    tag: "auth",
    summary: "Send a contact email code",
    description: "Mails a 6-digit code (10 minutes, 5 tries). The verified login email needs no code: it is saved at once and the answer is 200 with verified=true. Resend cooldown 60 seconds (429 RATE_LIMITED, details.retryAfterSec). A new code closes the older one. At most 10 codes an hour and 20 in 24 hours per person, 10 in 24 hours per address, contact and company codes counted together (429 RATE_LIMITED at a mail limit, with details.retryAfterSec, details.retryAt and details.reason MAIL_ACCOUNT or MAIL_ADDRESS).",
    body: body(obj({ email }, ["email"])),
    responses: {
      200: ok(obj({ email: str, verified: { type: "boolean", const: true } })),
      202: ok(obj({ cooldownSeconds: int, expiresAt: dateTime }), "Accepted"),
    },
  }),
  post("core", "/api/v1/me/contact/email", {
    tag: "auth",
    summary: "Verify the contact email",
    description: "The email must be the one the newest code was sent to. 400 EMAIL_CODE_INVALID (details.attemptsLeft on a wrong code), 400 EMAIL_CODE_EXPIRED, 429 RATE_LIMITED with details.reason TOO_MANY_ATTEMPTS.",
    body: body(obj({ email, code: { type: "string", pattern: String.raw`^\d{6}$` } }, ["email", "code"])),
    responses: { 200: ok(obj({ email: str, verified: { type: "boolean", const: true } })) },
  }),
  del("core", "/api/v1/me/contact/phone", {
    tag: "auth",
    summary: "Delete the contact phone",
    description: "Removes the number and its phone login from the account. 409 PHONE_IS_LOGIN when the phone is the account's only login. The contact in applications already sent does not change. Safe to repeat.",
    responses: { 200: ok(ref("Contact")), 409: { description: "PHONE_IS_LOGIN" } },
  }),
  del("core", "/api/v1/me/contact/email", {
    tag: "auth",
    summary: "Delete the contact email",
    description: "Removes the contact email. The login email stays. Safe to repeat.",
    responses: { 200: ok(ref("Contact")) },
  }),
  get("core", "/api/v1/me/bot-access", {
    tag: "auth",
    summary: "Read my push-bot entry",
    description: "Entry to the push-bot app is separate from the account, and the Push app ignores it. status NONE (never joined), WAITLISTED or ADMITTED. source says how an admitted account got in: OPEN (one of the first 200 open seats), INVITE, STAFF (a phone listed in BOT_STAFF_PHONES, or the review phone), PAID (a PRO or ULTRA plan, no seat taken) or PUBLIC (BOT_ACCESS_OPEN=true). invitesLeft is how many people the account's invite link can still admit, 0 when it is not admitted. phoneVerified is true for a verified phone, or a country outside Korea (PUT /me/contact/country), and otherwise POST /me/bot-access and redeem answer 403 PHONE_REQUIRED. push-bot sends the header X-Client-App: push-bot; with it, every /api/v1/bots route (core, the AI service and the gateway alike; the gateway checks it first) answers 403 BOT_ACCESS_REQUIRED unless the account is ADMITTED. Requests without the header (the Push app) are not checked. Reading the state again admits a WAITLISTED account that now qualifies (PAID or PUBLIC). Open before the terms are agreed, for the phone step: then it only reads and admits nobody. Redeem admits a PAID or PUBLIC account without spending the invite. Personal accounts only (403 FORBIDDEN).",
    responses: { 200: ok(ref("BotAccess")) },
  }),
  post("core", "/api/v1/me/bot-access", {
    tag: "auth",
    summary: "Join push-bot",
    description: "Needs a verified phone, or a country outside Korea (PUT /me/contact/country) (403 PHONE_REQUIRED). A staff phone is admitted at once. Otherwise the account takes one of the 200 open seats while any are left, first come first served, and waits on the waitlist after that. Concurrent joins never hand out more than 200 seats. Safe to repeat: an admitted account stays as it is, and a waitlisted one takes a seat if one is free.",
    responses: { 200: ok(ref("BotAccess")) },
  }),
  get("core", "/api/v1/me/bot-access/invites", {
    tag: "auth",
    summary: "List my push-bot invite",
    description: "One reusable link per admitted account, made on the first read. remaining counts the people it can still admit and total is its capacity. usedAt is the latest entry with the link, or null when nobody used it. An account that is not admitted gets an empty list.",
    responses: { 200: okList(ref("BotInvite")) },
  }),
  post("core", "/api/v1/me/bot-access/invites", {
    tag: "auth",
    summary: "Make or return my push-bot invite link",
    description: "Every admitted account has one reusable link, an invited one included. 201 when the link is made, 200 with the same link afterwards. The link is <web origin>/invite/<code>, or pushbot://invite/<code> while the web page is off, and admits up to total accounts. 403 BOT_ACCESS_REQUIRED when the account is not admitted.",
    responses: { 201: ok(ref("BotInvite"), "Created"), 200: ok(ref("BotInvite")) },
  }),
  post("core", "/api/v1/me/bot-access/redeem", {
    tag: "auth",
    summary: "Enter push-bot with an invite",
    description: "Needs a verified phone, or a country outside Korea (PUT /me/contact/country) (403 PHONE_REQUIRED). The code is case-insensitive. Admits the caller with source INVITE and its own link with two uses, and spends one use of the link. An admitted caller spends nothing and gets its entry back. 404 NOT_FOUND for an unknown code, 409 INVITE_EXHAUSTED when both uses are gone; either way the caller stays on, or is put on, the waitlist. Five tries an hour per account, then 429 RATE_LIMITED (details.reason TOO_MANY_ATTEMPTS).",
    body: body(obj({ code: { type: "string", pattern: "^[0-9A-Za-z]{8}$" } }, ["code"])),
    responses: { 200: ok(ref("BotAccess")) },
  }),
  del("core", "/api/v1/me", {
    tag: "auth",
    summary: "Delete account",
    description: "Marks the account for deletion (logging in within 30 days restores it), revokes all sessions, and disconnects Google Calendar, Drive, Notion and GitHub at once with everything imported from them; a restored account connects them again. A sole company ADMIN also marks the company; an ADMIN with other members gets 409 ADMIN_TRANSFER_REQUIRED.",
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/me/message-reports", {
    tag: "auth",
    summary: "Report an AI answer",
    description: "Reports one message of the caller's conversation with the given bot. 201 with the new report id. The same user and message again is 200 with the first id, and no second row is written. 400 VALIDATION_ERROR for a missing or non-UUID messageId or botId, a reason outside harmful, wrong and other, or a note that is not a string of at most 500 characters. 404 NOT_FOUND when the message is not in the caller's conversation with that bot.",
    body: body(messageReportBody),
    responses: {
      201: ok(obj({ id: uuid }), "Created"),
      200: ok(obj({ id: uuid }), "Already reported"),
      400: { description: "VALIDATION_ERROR: bad reason, messageId or botId, or note" },
      404: { description: "NOT_FOUND: the message is not in the caller's conversation with that bot" },
    },
  }),
  post("core", "/api/v1/me/content-reports", {
    tag: "auth",
    summary: "Report a post, a comment or a person",
    description: "Stores a report with a copy of the text and picture keys of the moment; the API never gives either back. A thing the caller reported before is 200 with the first id, whatever has happened since. A note of only spaces counts as none. 404 NOT_FOUND when the thing does not exist, its author is being deleted, or a block hides the post or comment; a person is 404 only if they blocked the caller. 400 VALIDATION_ERROR with details.field for a bad field, or targetId for the caller's own post, comment or account. 429 RATE_LIMITED with details.reason TOO_MANY_REPORTS after 20 new reports in a Korean day. A picture only a report still holds is 404.",
    body: body(contentReportBody),
    responses: {
      201: ok(obj({ id: uuid }), "Created"),
      200: ok(obj({ id: uuid }), "Already reported"),
      400: { description: "VALIDATION_ERROR: a bad field, or the caller's own content" },
      404: { description: "NOT_FOUND: no such thing for the caller" },
      429: { description: "RATE_LIMITED: more than 20 new reports in the Korean day" },
    },
  }),
  post("core", "/api/v1/me/crash-reports", {
    tag: "auth",
    summary: "Relay an app crash report",
    description: "Forwards one app crash to error monitoring after scrubbing emails, phone numbers, tokens and long secrets. Nothing is stored. breadcrumbs are accepted and not kept. 202 when accepted. 400 VALIDATION_ERROR for a missing or oversized appVersion, build, osVersion or message, a platform outside ios and android, a stack over 65536 UTF-8 bytes, breadcrumbs that are not an array of at most 50 strings of 500 characters, or an occurredAt that is not a parseable date-time. 401 when the bearer token is missing or invalid. 429 RATE_LIMITED with details.reason TOO_MANY_REPORTS and details.maxPerHour 20 when the caller sent more than 20 reports in the last hour.",
    body: body(crashReportBody),
    responses: {
      202: accepted,
      400: { description: "VALIDATION_ERROR: a bad or missing field" },
      401: { description: "UNAUTHENTICATED: missing or invalid bearer token" },
      429: { description: "RATE_LIMITED: more than 20 crash reports in the last hour" },
    },
  }),
  get("core", "/api/v1/ai/jobs/{id}", {
    tag: "ai",
    summary: "AI job status",
    description: "Visible to the job owner and members of the job's company.",
    params: [pathParam("id")],
    responses: { 200: ok(ref("AiJob")) },
  }),
  post("core", "/api/v1/postings/{id}/fit", {
    tag: "ai",
    summary: "Queue a posting fit analysis",
    description: "Enqueues a fit job for one of the user's documents against the posting; poll GET /api/v1/ai/jobs/{jobId}. The job result includes fitScore, parts, topGap, plan, and reachable (the score if the weakest part were 10). A missing document or posting is 404; an archived document is 409 INVALID_TRANSITION. Without the AI transfer agreement: 403 CONSENT_REQUIRED. 402 INSUFFICIENT_CREDITS when the balance cannot cover the reserve. 429 QUEUE_BUSY (details.retryAfterSec, details.ahead: the caller's own queued jobs) under backpressure. Also 429 QUEUE_BUSY with details.reason BILLING_LOCKED and retryAfterSec 5 when a Stripe webhook holds the owner's billing row for more than 3 s; nothing was written, retry the same request.",
    params: [pathParam("id")],
    body: body(obj({ documentId: uuid })),
    responses: { 202: ok(obj({ jobId: uuid }), "Accepted") },
  }),
  get("gateway", "/api/v1/integrations/job-sites", {
    tag: "ai",
    summary: "Job site integrations catalog",
    responses: { 200: okList(ref("JobSite")), 304: notModified },
  }),

  get("core", "/api/v1/legal", {
    tag: "consents",
    summary: "Current terms documents",
    auth: "public",
    description: "The newest published version of each document, its effective day (Korean date) and address. version is what to send as termsVersion. previous is the version in force right before the newest one while that one is only announced, else null; it is also null while the current version has no page for the one before it. With Accept-Language en the addresses end in ?lang=en and show the English text of the same version.",
    responses: { 200: ok(ref("LegalDocuments")) },
  }),
  put("core", "/api/v1/me/consents/connections/{service}", {
    tag: "consents",
    summary: "Agree to a connection",
    description: "Before connecting Calendar, Drive or Notion, and before saving an API key of Anthropic or OpenAI for Code. service is calendar, drive, notion, anthropic or openai (the last two also need the plan and terms of GET /api/v1/me/code-keys: 403 PLAN_REQUIRED, TERMS_UPDATE_REQUIRED or FEATURE_DISABLED). Agreeing again returns the first record. Disconnecting, or deleting the key, withdraws it, and a new connection needs a new agreement; leaving the OAuth page does not. 400 VALIDATION_ERROR (details.field version) when version is not the current consentVersion of the connection's status. Without it connect, sync and import answer 403 CONNECTION_CONSENT_REQUIRED (details.service, details.version).",
    params: [pathParam("service", { ...enumOf("calendar", "drive", "notion", "anthropic", "openai"), example: "calendar" })],
    body: body(closed({ version: str, language: enumOf("ko", "en") })),
    responses: { 200: ok(ref("ConnectionConsent")) },
  }),
  get("core", "/api/v1/me/consents", {
    tag: "consents",
    summary: "Get data consents",
    responses: { 200: ok(ref("Consents")) },
  }),
  put("core", "/api/v1/me/consents", {
    tag: "consents",
    summary: "Update data consents",
    description: "Send referenceData, aiTransfer, conversationMemory, or any of them. aiTransfer true stores the AI overseas-transfer version and time; aiTransfer false clears both. referenceData false deletes the user's reference samples and leaves the AI transfer agreement alone. An older app that sends referenceData true without an aiTransfer key still grants the AI transfer. referenceData true turns the reference data on only with referenceDataVersion 2.0 and only while referenceConsent.available is true; otherwise it stays off. referenceData false needs no version, but only with the version it counts as an answer to the current question. Any other referenceDataVersion is 400 VALIDATION_ERROR. aiTransfer true without a version is stored as 1.0 and never replaces an agreement to the current notice. aiTransferVersion (1-64 characters) is accepted only with aiTransfer true, or with referenceData true when aiTransfer is absent, and stores the disclosure version and the time the user agreed to send data to third-party AI providers. A version older than the stored one that is still valid changes nothing. aiTransferDeclinedVersion 2.1 stores that the user keeps the agreement to 2.0; not together with aiTransfer or referenceData. Agreeing or withdrawing later clears it. conversationMemory is the optional Bot 대화 기억 consent: it stores the time and the consent wording version, and false deletes every stored conversation memory. conversationMemoryVersion names the wording the user saw (default 1.0). Bots save and recall past turns, saved memories and topic notes only while the consent is on. Turning it off keeps the saved memories, unused, until the user deletes them. marketing is the optional 제품 업데이트·광고 consent (same value as marketing on /me/consents/terms): it stores the choice and its time, and every choice from either endpoint is recorded in marketing_consent_events.",
    body: body(obj({ referenceData: bool, referenceDataVersion: enumOf("2.0"), aiTransfer: bool, aiTransferVersion: { type: "string", minLength: 1, maxLength: 64 }, aiTransferDeclinedVersion: enumOf("2.1"), conversationMemory: bool, conversationMemoryVersion: { type: "string", enum: ["1.0", "1.1", "2.0"] }, marketing: bool }, [])),
    responses: { 200: ok(ref("Consents")) },
  }),
  put("core", "/api/v1/me/consents/terms", {
    tag: "consents",
    summary: "Store signup terms",
    description: "Unknown keys are rejected. The body needs marketing, or all three of age14, serviceTerms, and privacy. Those three flags are accepted only as true and cannot be cleared. termsVersion is accepted only with those three, max 64 UTF-16 code units. It is stored on the first agreement. The same version again keeps the stored version and timestamps. A newer version copies the previous agreement into user_consent_history and then stores the new version and timestamps; an older one keeps the stored version and timestamps. 400 VALIDATION_ERROR (details.field termsVersion) for a version that cannot be agreed to now: not published yet, already replaced by a newer version in force, or unknown. Read GET /legal again then. Omitted version is 1.3. Each marketing value sent is recorded in marketing_consent_events. joinBot true: after the consent is saved the account joins push-bot as POST /me/bot-access does, and the answer also has botAccess. When the join is refused the consent stays, the answer is 200 with botAccess null and botAccessError.code (the code that route answers, such as PHONE_REQUIRED or TERMS_REQUIRED): send only the join again. Sending it twice takes one seat. country, only with the three required flags and termsVersion 1.5 or newer: the country of a person who gives no phone number, saved before joinBot joins. It is refused as in PUT /me/contact/country, and then nothing of the request is saved.",
    body: body({
      ...obj({
        age14: bool,
        serviceTerms: bool,
        privacy: bool,
        marketing: bool,
        termsVersion: { type: "string", minLength: 1, maxLength: 64 },
        joinBot: bool,
        country: { type: "string", pattern: "^[A-Z]{2}$" },
      }, []),
      additionalProperties: false,
    }),
    responses: { 200: ok(ref("TermsConsents")) },
  }),

  post("core", "/api/v1/uploads/images", {
    tag: "uploads",
    summary: "Upload an image",
    description: "multipart/form-data with a `file` part, max 10 MiB. The part content type must match the sniffed bytes. image/jpg and image/pjpeg count as JPEG. image/heif counts as HEIC. 413 PAYLOAD_TOO_LARGE. While the server takes no pictures: 422 PICTURE_UPLOADS_OFF (details.field file), and nothing is stored. Where pictures are read first: 422 PICTURE_HOLDS_NUMBER (details.field file, maskedKinds, which is empty for a long number of no known kind) when a number is seen, 422 PICTURE_NOT_READABLE (details.field file) when the text could not be checked, which is every HEIC file, and 503 TEMPORARILY_UNAVAILABLE when the reader did not answer; nothing is stored in any of them.",
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: obj({ file: { type: "string", format: "binary" } }),
          encoding: { file: { contentType: imageTypes.join(", ") } },
        },
      },
    },
    responses: { 201: ok(ref("UploadedImage"), "Created") },
  }),
  get("core", "/api/v1/uploads/images/{name}", {
    tag: "uploads",
    summary: "Download an uploaded image",
    auth: "public",
    params: [pathParam("name", { type: "string", pattern: String.raw`^[0-9a-f]{32}\.(jpg|png|webp|heic)$`, example: "0123456789abcdef0123456789abcdef.png" })],
    responses: {
      200: {
        description: "Image bytes; content type follows the file extension",
        content: Object.fromEntries(imageTypes.map((type) => [type, { schema: { type: "string", format: "binary" } }])),
      },
    },
  }),
];

export const schemas = {
  Contact: obj({
    phone: { ...nullable(str), description: "E.164, set after an SMS code" },
    email: { ...nullable(str), description: "Contact email, set after a mail code or by choosing the verified login email" },
    loginEmail: { ...nullable(str), description: "The verified login email, or null" },
  }),
  BotAccess: obj({
    status: enumOf("NONE", "WAITLISTED", "ADMITTED"),
    source: { ...nullable(enumOf("OPEN", "INVITE", "STAFF", "PAID", "PUBLIC")), description: "How an admitted account got in; null otherwise" },
    invitesLeft: int,
    phoneVerified: bool,
    joinedAt: { ...nullable(dateTime), description: "When the account first joined or redeemed; the waitlist order" },
    admittedAt: nullable(dateTime),
  }, ["status", "source", "invitesLeft", "phoneVerified", "joinedAt", "admittedAt"]),
  BotInvite: obj({
    code: { type: "string", pattern: "^[0-9A-Z]{8}$" },
    url: { type: "string", description: "<web origin>/invite/<code>, or pushbot://invite/<code> while the web page is off" },
    createdAt: dateTime,
    usedAt: { ...nullable(dateTime), description: "The latest entry with the link; null when nobody used it" },
    remaining: { type: "integer", description: "People the link can still admit" },
    total: { type: "integer", description: "People the link can admit in all" },
  }, ["code", "url", "createdAt", "usedAt", "remaining", "total"]),
  AiJob: obj({
    id: uuid,
    type: enumOf("chat", "employer_ai", "document", "fit", "ingest", "notify"),
    status: enumOf("QUEUED", "RUNNING", "RETRY", "DONE", "FAILED", "DEAD", "CANCELLED"),
    outcome: { ...nullable(ref("RunOutcome")), description: "DONE with result.awaiting: interrupted; DONE: succeeded; FAILED or DEAD: failed; CANCELLED: cancelled; otherwise null" },
    endedAt: nullable(dateTime),
    progress: { ...any, description: "payload.progress or null" },
    result: { ...any, description: "Job result JSON or null" },
    error: { ...any, description: "Job error JSON or null" },
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  LegalDocuments: obj({
    version: str,
    effectiveOn: date,
    documents: obj({
      termsOfService: ref("LegalDocument"),
      privacyPolicy: ref("LegalDocument"),
      privacyConsent: ref("LegalDocument"),
      marketingConsent: ref("LegalDocument"),
      paidTerms: ref("LegalDocument"),
    }),
    previous: nullable(obj({ version: str, effectiveOn: date, termsOfServiceUrl: str, privacyPolicyUrl: str })),
  }),
  LegalDocument: obj({ version: str, effectiveOn: date, url: str }),
  ConnectionConsent: obj({ service: enumOf("calendar", "drive", "notion", "anthropic", "openai"), version: str, language: enumOf("ko", "en"), agreedAt: dateTime }),
  ConsentTerms: obj({
    version: nullable(str),
    age14At: nullable(dateTime),
    serviceTermsAt: nullable(dateTime),
    privacyAt: nullable(dateTime),
    marketing: bool,
    marketingAt: nullable(dateTime),
    termsValid: { ...bool, description: "False when the user must agree to the terms again (also when there is no agreement, version null). True while the stored version is at least the newest version whose effective day has come, in Korean time: 1.1 until 2027-01-20, then 1.3, then 1.4 from its effective day (GET /legal). A version that is published but not in force yet is never required." },
  }),
  Consents: obj({
    referenceData: bool,
    updatedAt: nullable(dateTime),
    terms: ref("ConsentTerms"),
    referenceConsent: obj({
      available: { ...bool, description: "True on a server that neither stores nor uses sentences of a document. While false, do not show the question or offer turning it on; turning it off always works." },
      version: nullable(str),
      at: { ...nullable(dateTime), description: "When the user answered the current question" },
      askAgain: { ...bool, description: "An earlier agreement was cancelled and the user has not answered the current question" },
    }),
    aiTransfer: obj({
      version: nullable(str),
      at: nullable(dateTime),
      aiTransferValid: { ...bool, description: "True when the agreement covers the current notice (version 2.0 or newer, or web-employer-1.0). False with a version means: show the current notice." },
      noticeVersion: { ...str, description: "The text to show now: 2.1 for an account that terms 1.5 cover, else 2.0. Send it as aiTransferVersion." },
      updateOffered: { ...bool, description: "The user agreed to 2.0 and has neither agreed to 2.1 nor declined it. Ask once; 2.0 stays valid either way." },
    }),
    conversationMemory: obj({
      enabled: { ...bool, description: "False for an agreement to an older wording once coversSavedMemories is true" },
      consentVersion: { ...str, description: "The wording to show now" },
      coversSavedMemories: { ...bool, description: "Whether that wording also covers saved memories" },
      version: nullable(str),
      at: { ...nullable(dateTime), description: "Last time the user turned it on or off" },
    }),
  }),
  TermsConsents: {
    allOf: [ref("Consents"), obj({
      botAccess: { ...nullable(ref("BotAccess")), description: "Only with joinBot true" },
      botAccessError: obj({ code: str }),
    }, [])],
  },
  UploadedImage: obj({
    key: { type: "string", pattern: String.raw`^[0-9a-f]{32}\.(jpg|png|webp|heic)$` },
    url: { type: "string", description: "/api/v1/uploads/images/<key>" },
  }),
  JobSite: obj({
    provider: enumOf("WANTED", "JUMPIT", "JOBKOREA"),
    enabled: bool,
    permissionVerified: bool,
    mode: enumOf("MANUAL_CHECKLIST"),
    supportedFields: arr(str),
    checklist: arr(str),
  }),
} satisfies Record<string, Schema>;
