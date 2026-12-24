import type { Route } from "./shared.ts";
import { get, post, patch, del, ref, obj, closed, arr, str, int, uuid, dateTime, nullable, enumOf, body, ok, noContent, pathParam } from "./shared.ts";

const id = pathParam("id");
const text = { ...str, minLength: 1, maxLength: 300, description: "One fact the bots keep about the user, in Korean. Outer spaces are dropped." };

const feedbackAction = enumOf("hide", "not_useful");

export const schemas = {
  UserMemory: obj({
    id: uuid, text: str, createdAt: dateTime, updatedAt: dateTime,
    sourceConversationId: nullable(str), sourceMessageId: nullable(str), sourceBotId: nullable(str),
  }),
  MemoryTopic: obj({ id: uuid, title: str, body: str, botId: nullable(str), createdAt: dateTime, updatedAt: dateTime }),
  UpdateUserMemoryBody: closed({ text, expectedUpdatedAt: dateTime }, ["text"]),
  CheckFeedbackBody: closed({
    itemKey: { ...str, minLength: 1, maxLength: 200 },
    action: feedbackAction,
  }),
  CheckFeedback: obj({ itemKey: str, action: feedbackAction, expiresAt: dateTime }),
};

export const routes: Array<Route> = [
  get("core", "/api/v1/me/memories", {
    tag: "me",
    summary: "List what the bots remember about the user",
    description: "Newest change first, at most 200. Every bot of the user reads these at the start of a turn; the AI service writes them with its remember tool.",
    responses: { 200: ok(arr(ref("UserMemory"))) },
  }),
  del("core", "/api/v1/me/memories", {
    tag: "me",
    summary: "Forget everything",
    description: "Deletes every memory and every topic note of the user.",
    responses: { 204: noContent },
  }),
  get("core", "/api/v1/me/memory-topics", {
    tag: "me",
    summary: "List the topic notes the bots keep about the user",
    description: "Longer notes the bots group memories into, newest change first, at most 200. botId is null for a note every bot reads. Listing and deleting work while the memory agreement is off.",
    responses: { 200: ok(arr(ref("MemoryTopic"))) },
  }),
  del("core", "/api/v1/me/memory-topics/{id}", {
    tag: "me",
    summary: "Delete one topic note",
    params: [id],
    responses: { 204: noContent, 404: { description: "NOT_FOUND" } },
  }),
  del("core", "/api/v1/me/conversation-memories", {
    tag: "me",
    summary: "Forget past Bot conversations",
    description: "Deletes the user's conversation memory (embedded past turns that bots recall in later threads). The threads themselves stay. Turning the conversationMemory consent off deletes them too.",
    responses: { 204: noContent },
  }),
  patch("core", "/api/v1/me/memories/{id}", {
    tag: "me",
    summary: "Correct a memory",
    params: [id],
    body: body(ref("UpdateUserMemoryBody")),
    responses: { 200: ok(ref("UserMemory")) },
  }),
  del("core", "/api/v1/me/memories/{id}", {
    tag: "me",
    summary: "Forget one memory",
    params: [id],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/me/check-feedback", {
    tag: "me",
    summary: "Hide a check suggestion for 30 days",
    description: "action=hide or not_useful. The SQL detection step skips the item until expiresAt; repeating the same action refreshes the 30 days.",
    body: body(ref("CheckFeedbackBody")),
    responses: { 200: ok(ref("CheckFeedback")) },
  }),
  post("core", "/api/v1/me/suggestion-outcomes", {
    tag: "me",
    summary: "Record what the user did with a suggestion",
    description: "The Idempotency-Key is the dedupe key: the first write answers 201, a repeat of the same key answers 200 and stores nothing. Does not hide the suggestion; use POST /me/check-feedback or /me/suggestions/{id}/dismiss for that.",
    body: body(closed({
      itemKey: { ...str, minLength: 1, maxLength: 200, description: "The suggestion key, as check-feedback uses it" },
      outcome: enumOf("accepted", "started", "dismissed"),
    })),
    responses: {
      201: ok(obj({ itemKey: str, outcome: enumOf("accepted", "started", "dismissed") }), "Recorded"),
      200: ok(obj({ itemKey: str, outcome: enumOf("accepted", "started", "dismissed") }), "Already recorded"),
      400: { description: "VALIDATION_ERROR" },
    },
  }),
  get("core", "/api/v1/me/suggestion-outcomes/summary", {
    tag: "me",
    summary: "Count suggestion outcomes per outcome and per item key",
    description: "Only the caller's rows with createdAt in [from, to], at most 366 days. totals counts every outcome; items lists the top 100 item keys by total.",
    params: [
      { name: "from", in: "query", required: true, schema: dateTime },
      { name: "to", in: "query", required: true, schema: dateTime },
    ],
    responses: {
      200: ok(obj({
        totals: obj({ accepted: int, started: int, dismissed: int }),
        items: arr(obj({ itemKey: str, accepted: int, started: int, dismissed: int })),
      })),
      400: { description: "VALIDATION_ERROR" },
    },
  }),
];
