import type { Route } from "./shared.ts";
import {
  get, post, patch, del, ref, nullable, obj, closed, arr, str, int, bool, uuid, dateTime, enumOf,
  body, ok, okPage, noContent, sse, pathParam, query, pageParams,
} from "./shared.ts";
import { a2uiVersionHeader, chatEvents, stamped } from "./chat-events.ts";

export const id =pathParam("id");

const maskedKinds = { type: "array", items: enumOf("RESIDENT_NUMBER", "PASSPORT", "DRIVER_LICENCE", "CARD", "CARD_CODE", "ACCOUNT", "HEALTH_INSURANCE", "SSN"), description: "What was hidden in the content; empty when nothing was." };
const streamEvents = Object.fromEntries(Object.entries(chatEvents).map(([name, event]) => [name, stamped(event)]));

const chatStreamDescription = "Frames are `id: <seq>` + `data: <json>` with no `event:` line; the event name is the JSON `type` field. "
  + "The stream starts with `retry: 400`. An idle poll sends the SSE comment `: ping`; clients ignore it. "
  + "The stream closes after done, error, or cancelled. Every job ends with one of the three: a job that ends without writing its own gets one from the database with the status change, error JOB_FAILED when it died and cancelled on every cancel path. "
  + "Every stored frame carries at and turn. cancelled carries resumable. "
  + "After SSE_MAX_POLLS polls (default 20) with no terminal event it closes with no error frame; reconnect via GET .../messages/stream/active with ?after=<last seq>. "
  + "done with `awaiting` means the turn paused for an approval or choice card (operation is null). done with a null operation and no awaiting ends a job that wrote no reply, such as a card answer the run dropped. A stream-level failure emits an error frame without seq. "
  + "The queued job writes one status frame, text 대기 중, with phase queued, since, and ahead. This stream carries no other status: the phases thinking, working and waiting, and the notice event, are written only in a bot thread (GET /bots/{id}/stream). A status row stored before phases has text only. The employer flows send their results as tool, plan and token frames. "
  + "Every Bot card (approval, choice, plan, paper, todo, diff, fit, result) arrives as an a2ui frame: an A2UI surface of the Push catalog, in v0.9.1 or, with the request header A2UI-Version: 1.0, in 1.0. The card fields stay on the stored chat_events row, which services/ai turns into the surface, and are never sent. A card the server answered itself (a choice with auto) sends no frame; the Bot says what it picked in a token. "
  + "The loop guard stops a run when the same tool call repeats 3 times: it sends a choice card (a2ui kind choice, approval kind LOOP_GUARD) with option ids retry_other (label \"다른 방법으로 다시 해 줘\") and stop (label \"여기서 멈춰\"), answered through POST .../approvals/{surfaceId}. "
  + "Inside a surface, the action answer carries {optionId, optionIds?} for POST .../approvals/{surfaceId}. After answering, the client sets /open to false and /picked to the sent ids itself; the server sends no update. The actions open_review, share, result_action, open_plan, change and open_posting are handled in the app and never sent. "
  + "The resume flow sends a fit surface after the analysis when a posting is known and managed AI is on, and after each boost cycle. During the analysis it sends the todo surface of list analyze, updated in place, with step ids resume, github, company (회사 조사), posting and fit, and READ tool lines with target, resultLine and extra. Subagent lines use their own tool names (for example posting_agent, resume_agent, company_agent, github_code, github_commits, fact_check, review_reader) and each sends a run line followed by an ok or err line; a client shows any tool name with its summary. In general chat the read_sources tool reads up to four pages and four documents at once and returns quote-checked findings. Flows close with one message whose sections, in order and only when non-empty, are 만든 것, 대신 정한 것, 확인이 필요한 점 and 다음. "
  + "In AUTO the resume flow stops only at the gates output_targets, strategy and review (the template pick), and at a gate that is blocked on the person: mode_select, validate_cap, ask, and intake when no attachment, page or document was given. Every other gate is answered by the server: the choice is stored with auto true, sends no frame, and the Bot says what it picked in a token. ALWAYS_ASK stops at every gate. "
  + "Gate ask is a RESUME_GATE choice sent when the analysis is blocked, such as a missing GitHub link, materials that do not say which role or posting to target, or materials that contradict each other. It comes at most once per run, has at most 3 options plus cancel, and a typed message answers it as free text. "
  + "Every field added after the first release is optional; a client that ignores it keeps working. "
  + "A new turn does not emit a file event. Replay drops a stored file event whose name ends in .md or whose mime is text/markdown. Other stored file events are still replayed. GET .../artifacts omits markdown. GET .../artifacts/{name} still downloads any artifact by name, including markdown. "
  + "think is stored and replayed; it carries seconds and phase only, never model reasoning. The plan surface of id strategy is the 수정 전략 card and of id feedback the 고칠 점 card; the paper surface is a draft preview, not a markdown file card. "
  + "A choice surface whose PushChoice answer is submit is answered with optionId submit and optionIds [submit, …picked ids]; ids from any answerable question are valid. The intake materials are a multiple question whose ids (m_file, m_posting, m_github) are answers; an unchecked id drops that material. Ids of a question with answerable false are not answers. An answer contains submit only when optionId is submit or submit is in optionIds. Without submit, chips and thumbnails use the sent ids and a missing section stays unset; a toggle uses the sent ids, and a toggle section with no id keeps its selected default. "
  + "Gate quality sits after review and before the template gate. It lists automatic fixes as a diff and recommendation toggles. When the posting cannot be read, the flow sends a plain chat message asking for the posting text and waits; the next message is taken as the posting, and a too-short reply asks again. The present gate (결과를 확인할까요?) is never asked: the flow saves the profile, stores the choice with auto true and no note, sends no frame for it, and goes on. The tool update_my_profile runs without an approval card; the client shows what changed and lets the person revert it.";

export const messageText = { type: "string", minLength: 1, maxLength: 20_000 };

export const PERSONAL_INTENTS = [
  "match_posting", "fit", "gaps", "experience", "boost",
  "find_postings", "deadline_postings", "applications", "calendar",
  "hub_profile", "offer_reply", "coffee_chat", "career_post",
];

export const aiOptions = nullable(closed({
  provider: {
    ...enumOf("OPENAI", "OPENROUTER", "CLAUDE", "GEMINI", "GROK"),
    description: "Model family. Every model call goes through OpenRouter (OPENROUTER_API_KEY only). There is no OpenAI key.",
  },
  model: { type: "string", minLength: 1 },
  effort: { ...enumOf("LOW", "MEDIUM", "HIGH", "MAX"), description: "Ignored. The plan sets it: personal FREE LOW, PRO MEDIUM, ULTRA HIGH; employer BASIC MEDIUM, PRO HIGH, ULTRA MAX." },
  ultraResume: { type: "boolean", description: "Requires the ULTRA plan" },
  webSearch: bool,
  models: { type: "object", additionalProperties: true },
}, ["provider", "model"]));

const postMessageBody = body(closed({
  text: messageText,
  context: closed({
    documentId: nullable(uuid),
    versionId: nullable(uuid),
    evidenceIds: {
      ...arr(uuid),
      description: "Ids of the caller's uploaded sources. A PDF, DOCX, or DOC attached with a fix, tailor, or improve request (고쳐, 고치, 맞춰, 맞추, 개선, tailor, improve) and no intent runs the resume flow on that file. The result event then has source external.",
    },
  }, []),
  ai: aiOptions,
  accessMode: { ...enumOf("ALWAYS_ASK", "AUTO", "BYPASS", "READ_ONLY", "SUGGEST", "CONFIRM_ACTIONS"), description: "SUGGEST maps to AUTO, CONFIRM_ACTIONS to ALWAYS_ASK; defaults to the saved user setting" },
  intent: enumOf("posting", "review", "interview", "general", ...PERSONAL_INTENTS),
  applicationId: nullable(uuid),
}, ["text"]));

const chatJob = obj({
  id: uuid,
  type: enumOf("CHAT_MESSAGE"),
  applicationId: { type: "null" },
  status: enumOf("QUEUED"),
  progress: { type: "null" },
  result: obj({ kind: enumOf("CHAT_MESSAGE"), value: obj({ jobId: uuid }) }),
  error: { type: "null" },
  inputRequest: { type: "null" },
  userMessage: obj({ id: uuid, text: str, masked: bool }),
  createdAt: dateTime,
  updatedAt: dateTime,
}, ["id", "type", "applicationId", "status", "progress", "result", "error", "inputRequest", "createdAt", "updatedAt"]);

const expectedRevision = closed({ expectedRevision: int });

export const routes: Array<Route> = [
  get("gateway", "/api/v1/conversations", {
    tag: "conversations",
    summary: "List conversations",
    description: "audience=EMPLOYER lists the caller's company conversations (403 BUSINESS_NOT_VERIFIED without a company); otherwise personal ones. Archived conversations are excluded unless archived=true. Ordered by updatedAt desc.",
    params: [
      ...pageParams,
      query("applicationId", uuid),
      query("q", str, "Case-insensitive match on title or last message text"),
      query("audience", enumOf("PERSONAL", "EMPLOYER")),
      query("archived", enumOf("true", "false"), "true lists only archived conversations. Any other value excludes them."),
    ],
    responses: { 200: okPage(ref("ConversationsListItem")) },
  }),
  get("gateway", "/api/v1/conversations/{id}", {
    tag: "conversations",
    summary: "Get a conversation",
    description: "Same item as one entry of the list, including archived conversations. 404 when the conversation is missing or not the caller's personal one. 400 when id is not a UUID.",
    params: [id],
    responses: { 200: ok(ref("ConversationsListItem")) },
  }),
  post("core", "/api/v1/conversations", {
    tag: "conversations",
    summary: "Create a conversation",
    description: "audience=EMPLOYER creates a company conversation. postingId and applicationId are allowed; a missing posting or an application outside the company is 404. Unknown keys are rejected. A personal create checks AI overseas-transfer acknowledgment and allowAiReadMyFiles first and is 403 CONSENT_REQUIRED until it is on, before any other check. An employer create skips that check. No company, or a company with no verified_at, is 403 BUSINESS_NOT_VERIFIED.",
    body: body(closed({
      title: { type: "string", maxLength: 300 },
      audience: enumOf("PERSONAL", "EMPLOYER"),
      applicationId: nullable(uuid),
      postingId: { ...nullable(uuid), description: "EMPLOYER only" },
    }, ["title"])),
    responses: { 201: ok(ref("Conversation"), "Created") },
  }),
  patch("core", "/api/v1/conversations/{id}", {
    tag: "conversations",
    summary: "Rename or pin a conversation",
    description: "409 REVISION_CONFLICT with details.currentRevision when expectedRevision does not match. 404 when the conversation is not visible to the caller.",
    params: [id],
    body: body(closed({
      expectedRevision: int,
      title: nullable({ type: "string", maxLength: 300 }),
      pinned: nullable(bool),
    }, ["expectedRevision"])),
    responses: { 200: ok(ref("Conversation")) },
  }),
  post("core", "/api/v1/conversations/{id}/archive", {
    tag: "conversations",
    summary: "Archive a conversation",
    description: "Also deletes company conversation PDF attachments and archives career evidence referenced only by this conversation. 409 REVISION_CONFLICT with details.currentRevision when expectedRevision does not match.",
    params: [id],
    body: body(expectedRevision),
    responses: { 200: ok(ref("Conversation")) },
  }),
  post("core", "/api/v1/conversations/{id}/unarchive", {
    tag: "conversations",
    summary: "Unarchive a conversation",
    description: "Same caller and expectedRevision rules as archive, including 409 REVISION_CONFLICT. Does not restore evidence or attachments removed by archive.",
    params: [id],
    body: body(expectedRevision),
    responses: { 200: ok(ref("Conversation")) },
  }),
  del("core", "/api/v1/conversations/{id}", {
    tag: "conversations",
    summary: "Delete a conversation",
    description: "A personal conversation is deleted by its owner. A company conversation is deleted only by a company admin. Removes the conversation, its messages, chat jobs, and workspace files. Approvals, attachments, and shares cascade.",
    params: [id],
    responses: { 204: noContent },
  }),
  get("ai", "/api/v1/conversations/{id}/turns", {
    tag: "conversations",
    summary: "List chat turns with their cards",
    description: "Newest first; one item per chat job, so a reopened conversation can draw its cards again. In a personal conversation only the caller's jobs are listed. "
      + "events are the stored stream frames (same shapes as the stream, with seq) minus status and done; consecutive token frames are joined into one, and markdown file events are dropped. "
      + "Cards are a2ui frames in the version A2UI-Version names, with the answer from the approvals row baked into their data model. userMessageId and assistantMessageId are the messages this job wrote, or null when it wrote none (a resumed job has no USER message; a turn that paused before replying has no ASSISTANT message). "
      + "answer is set on a job started by answering a card. 404 when the conversation is not visible.",
    params: [id, ...pageParams, a2uiVersionHeader],
    responses: { 200: okPage(ref("ConversationTurn")) },
  }),
  get("gateway", "/api/v1/conversations/{id}/messages", {
    tag: "conversations",
    summary: "List messages",
    description: "Newest first. In a personal conversation only the caller's messages are returned; company conversations show every member's. Attachments whose title or name ends in .md, or whose mime is text/markdown, are omitted.",
    params: [id, ...pageParams],
    responses: { 200: okPage(ref("Message")) },
  }),
  post("core", "/api/v1/conversations/{id}/messages", {
    tag: "conversations",
    summary: "Send a message (queue a chat job)",
    description: "Stores the USER message, rejects pending approval cards, and queues an AI job. Follow the reply via GET .../messages/stream/active. A missing conversation is 404. context.documentId must be one of the caller's documents (404 NOT_FOUND otherwise) and not archived (409 INVALID_TRANSITION). On a personal conversation, missing AI overseas-transfer acknowledgment, or allowAiReadMyFiles off, is 403 CONSENT_REQUIRED before credits, plan, or FEATURE_DISABLED, including when monthly credits are already used up. Employer conversations skip that consent check. 403 FEATURE_DISABLED when the monthly AI credit is used up or ultraResume is set without ULTRA. 503 NOT_CONFIGURED when managed AI is off. A company conversation with no verified_at is 403 BUSINESS_NOT_VERIFIED. Intent interview below PRO is 403 PLAN_REQUIRED with details.requiredPlan. When QUEUE_BACKEND is redis, a short balance is 402 INSUFFICIENT_CREDITS and a full queue is 429 QUEUE_BUSY with details.retryAfterSec and details.ahead (the caller's own queued jobs: the company's for employer chat, else the user's). Also 429 QUEUE_BUSY with details.reason BILLING_LOCKED and retryAfterSec 5 when a Stripe webhook holds the owner's billing row for more than 3 s; nothing was written, retry the same request.",
    params: [id],
    body: postMessageBody,
    responses: { 202: ok(chatJob, "Accepted") },
  }),
  post("gateway", "/api/v1/conversations/{id}/messages/stream", {
    tag: "conversations",
    summary: "Send a message and stream the reply",
    description: "Same body and checks as POST .../messages; a non-202 result from core is returned as is. " + chatStreamDescription,
    params: [id, a2uiVersionHeader],
    body: postMessageBody,
    responses: { 200: sse(streamEvents, "Chat reply stream") },
  }),
  get("gateway", "/api/v1/conversations/{id}/messages/stream/active", {
    tag: "conversations",
    summary: "Replay the active chat stream",
    description: "Streams events of the newest PENDING/RUNNING chat job after the given seq; 204 when no job is running. " + chatStreamDescription,
    params: [
      id,
      query("after", { type: "integer", minimum: 0 }, "Resume after this seq; the Last-Event-ID header is used when absent"),
      { name: "Last-Event-ID", in: "header", required: false, schema: str },
      a2uiVersionHeader,
    ],
    responses: { 200: sse(streamEvents, "Chat reply stream"), 204: { description: "No active chat job" } },
  }),
  post("gateway", "/api/v1/conversations/{id}/stream/cancel", {
    tag: "conversations",
    summary: "Cancel the active chat job",
    description: "409 CONFLICT when no job is running. The open stream receives a cancelled event, written with the cancel itself.",
    params: [id],
    responses: { 200: ok(obj({ jobId: uuid, status: enumOf("CANCELLED") })) },
  }),
  post("core", "/api/v1/conversations/{id}/attachments", {
    tag: "conversations",
    summary: "Upload a PDF attachment",
    description: "Company members only. A personal conversation, or one the caller cannot see, is 404. An unverified company is 403 BUSINESS_NOT_VERIFIED. pdf_attachment requires ULTRA, else 403 PLAN_REQUIRED with details.requiredPlan. PDF only, else 400. Over 10 MiB is 413 PAYLOAD_TOO_LARGE. The PDF is checked before it is stored, by the same rule as every upload: a page that is a picture of text is 422 UNREADABLE_SOURCE with details.reason SCANNED_PAGE, and so is no readable text at all, without a reason (details.field file); so is a PDF that cannot be read to the end, with details.reason LOCKED_OR_DAMAGED or TOO_LONG. 503 TEMPORARILY_UNAVAILABLE when it could not be checked. Nothing is stored on any of these. A PDF with a resident registration number is kept only as its masked text: mimeType text/plain, a name ending in .txt, originalRemovedReason RESIDENT_NUMBER. So is a PDF with a number in an attached file, or with an attached file that cannot be read (originalRemovedReason HOLDS_FILES). The fileName in the answer is the stored one, with a number in it masked. Where pictures are read (the test server), scanned pages and pictures in the PDF are read as for POST /api/v1/sources.",
    params: [id],
    body: {
      required: true,
      content: {
        "multipart/form-data": {
          schema: obj({ file: { type: "string", format: "binary", contentMediaType: "application/pdf" } }),
        },
      },
    },
    responses: { 201: ok(obj({ id: uuid, fileName: str, mimeType: enumOf("application/pdf", "text/plain"), size: { type: "integer", description: "Stored size in bytes" }, maskedKinds, originalRemovedReason: { ...nullable(enumOf("RESIDENT_NUMBER", "SENSITIVE_NUMBER", "HOLDS_FILES")), description: "As on GET /sources." } }, ["id", "fileName", "mimeType", "originalRemovedReason"]), "Created") },
  }),
  post("core", "/api/v1/conversations/{id}/approvals/{approvalId}", {
    tag: "conversations",
    summary: "Answer a chat approval or choice card",
    description: "Send optionId, or optionIds when more than one choice is selected. Every id must be one of the card's stored options. For a card with sections, send optionId submit and optionIds [submit, …picked ids]; ids from any answerable section are valid. Zero picks is [submit], not []. 400 VALIDATION_ERROR (field optionId or optionIds), 404, 409 APPROVAL_ALREADY_RESOLVED, 410 APPROVAL_EXPIRED past the card's expiresAt. Past expiresAt, reject still closes the card: 200 {status REJECTED} and nothing resumes. Returns 202 {id, status APPROVED, optionId, optionIds?, jobId} when the answer resumes the chat job (TOOL_ACTION, RESUME_GATE, or job-bound cards), else 200 without jobId.",
    params: [id, pathParam("approvalId")],
    body: body(closed({
      optionId: { type: "string", minLength: 1 },
      optionIds: arr({ type: "string", minLength: 1 }),
    }, [])),
    responses: {
      200: ok(ref("ConversationsApprovalAnswer")),
      202: ok(ref("ConversationsApprovalAnswer"), "Accepted; chat job resumed"),
    },
  }),
  get("core", "/api/v1/conversations/{id}/artifacts/{artifactId}", {
    tag: "conversations",
    summary: "Download a conversation artifact",
    description: "artifactId is the artifact file name (e.g. final.md, final.pdf), URL-encoded. Served as an attachment; type by extension. This route still downloads markdown. List and file events do not show it.",
    params: [id, pathParam("artifactId", str)],
    responses: {
      200: {
        description: "File bytes",
        content: Object.fromEntries(
          ["application/pdf", "text/markdown", "application/json", "text/plain", "application/octet-stream"]
            .map((type) => [type, { schema: { type: "string", format: "binary" } }]),
        ),
      },
    },
  }),
  get("ai", "/api/v1/conversations/{id}/artifacts", {
    tag: "conversations",
    summary: "List document artifacts attached to messages",
    description: "Omits markdown: a .md title, name, or file name, or mime text/markdown. Other artifacts stay.",
    params: [id],
    responses: { 200: ok(arr(ref("Artifact"))) },
  }),
  post("ai", "/api/v1/conversations/{id}/share", {
    tag: "conversations",
    summary: "Create a share link",
    description: "Issues a new token; any previous token for the conversation stops working. The link expires at expiresAt.",
    params: [id],
    responses: { 200: ok(obj({ token: str, path: str, expiresAt: dateTime })) },
  }),
  del("ai", "/api/v1/conversations/{id}/share", {
    tag: "conversations",
    summary: "Revoke the share link",
    description: "The current token stops working. Owner only.",
    params: [id],
    responses: { 200: ok(obj({ revoked: bool })) },
  }),
  get("ai", "/api/v1/conversations/shared/{token}", {
    tag: "conversations",
    summary: "Read a shared conversation",
    description: "Returns the newest 500 messages, oldest first. Rate-limited per IP.",
    auth: "public",
    params: [pathParam("token", str)],
    responses: {
      200: ok(obj({
        title: str,
        messages: arr(obj({ role: str, text: str, createdAt: dateTime })),
      })),
    },
  }),
];

const { status: _status, done: _done, ...turnEvents } = chatEvents;

export const schemas = {
  ConversationTurn: obj({
    jobId: uuid,
    status: enumOf("PENDING", "RUNNING", "DONE", "FAILED", "CANCELLED"),
    createdAt: dateTime,
    userMessageId: nullable(uuid),
    assistantMessageId: nullable(uuid),
    answer: nullable(obj({ approvalId: uuid, optionId: nullable(str), optionIds: arr(str) }, ["approvalId", "optionId"])),
    events: arr({ oneOf: Object.values(turnEvents) }),
  }),
  Conversation: obj({
    id: uuid,
    revision: int,
    applicationId: nullable(uuid),
    title: str,
    pinned: bool,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  ConversationsListItem: obj({
    id: uuid,
    revision: int,
    applicationId: nullable(uuid),
    title: str,
    pinned: bool,
    createdAt: dateTime,
    updatedAt: dateTime,
    status: enumOf("NEEDS_APPROVAL", "RUNNING", "DONE"),
    queuePosition: {
      ...nullable(int),
      description: "Pending chat jobs of the same owner (the company for employer conversations, else the user) queued before this conversation's pending job. 0 means none of the owner's jobs is ahead. Null when it has none.",
    },
    lastLine: {
      ...nullable(str),
      description: "NEEDS_APPROVAL: the waiting card's title. RUNNING: the newest status text or tool line (summary · target) of the queued or running job. Null otherwise.",
    },
    lastMessagePreview: { type: "string", maxLength: 140 },
    createdBy: obj({ displayName: str }),
    postingId: nullable(uuid),
  }, ["id", "revision", "applicationId", "title", "pinned", "createdAt", "updatedAt", "status", "lastLine", "lastMessagePreview", "createdBy", "postingId"]),
  Message: obj({
    id: uuid,
    conversationId: uuid,
    role: { type: "string", description: "USER or ASSISTANT" },
    text: str,
    attachments: arr(ref("ConversationsMessageAttachment")),
    operationId: nullable(uuid),
    createdAt: dateTime,
  }),
  ConversationsMessageAttachment: obj({
    type: { type: "string", description: "e.g. DOCUMENT_VERSION, EVIDENCE" },
    id: str,
    documentId: str,
    title: str,
    fileName: { type: "string", description: "Uploaded PDF name, present when id is an attachment of this conversation" },
    size: { type: "integer", description: "Uploaded PDF size in bytes, present with fileName" },
    documentTitles: { ...arr(str), description: "APPLICATION chips in a company conversation: snapshot titles and file names. Absent for every other attachment, and when the application is not this company's." },
  }, ["type", "id"]),
  ConversationsApprovalAnswer: obj({
    id: uuid,
    status: enumOf("APPROVED", "REJECTED"),
    optionId: str,
    optionIds: arr(str),
    jobId: uuid,
  }, ["id", "status", "optionId"]),
  Artifact: obj({
    type: nullable(str),
    id: nullable(str),
    title: str,
  }),
};

