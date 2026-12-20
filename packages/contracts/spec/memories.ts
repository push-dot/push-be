import type { Route } from "./shared.ts";
import { get, post, patch, del, ref, obj, closed, arr, str, uuid, dateTime, nullable, enumOf, body, ok, noContent, pathParam } from "./shared.ts";

const id = pathParam("id");
const text = { ...str, minLength: 1, maxLength: 300, description: "One fact the bots keep about the user, in Korean. Outer spaces are dropped." };

const feedbackAction = enumOf("hide", "not_useful");

export const schemas = {
  UserMemory: obj({
    id: uuid, text: str, createdAt: dateTime, updatedAt: dateTime,
    sourceConversationId: nullable(str), sourceMessageId: nullable(str), sourceBotId: nullable(str),
  }),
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
    responses: { 204: noContent },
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
];
