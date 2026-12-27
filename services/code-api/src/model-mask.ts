/**
 * The last gate before a body goes to a model company: every string in it, masked by the one rule. The same exceptions
 * as the AI service (app/framework/outgoing.py).
 */

import { maskSensitiveNumbers, maskSensitiveNumbersInJson } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { isJsonObject } from "./http.ts";
import type { Json, JsonObject } from "./http.ts";

/** Identifiers, and parts that are not text: a picture, a file, what a company signed or encrypted. */
const AS_SENT: ReadonlySet<string> = new Set([
  "id", "tool_use_id", "tool_call_id", "call_id", "name", "model", "type", "role", "image_url", "input_audio", "file",
  "file_data", "data", "signature", "encrypted_content",
]);

/** Every string inside what a tool was called with: there a `name` or a `data` is what somebody wrote. */
const values = (value: Json): Json => {
  if (typeof value === "string") {return maskSensitiveNumbers(value);}
  if (Array.isArray(value)) {return value.map(values);}
  return isJsonObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, values(item ?? null)])) : value;
};

const walk = (value: Json): Json => {
  if (typeof value === "string") {return maskSensitiveNumbers(value);}
  if (Array.isArray(value)) {return value.map(walk);}
  // A signed thinking block goes back as the company wrote it: a changed one is refused.
  if (!isJsonObject(value) || typeof value.signature === "string") {return value;}
  return maskedBody(value);
};

const field = (key: string, item: Json): Json => {
  if (AS_SENT.has(key)) {return item;}
  if (key === "arguments" && typeof item === "string") {return maskSensitiveNumbersInJson(item);}
  // Anthropic puts a tool call's arguments in `input`. The `input` of OpenAI is the list of messages.
  return key === "input" && isJsonObject(item) ? values(item) : walk(item);
};

/** A new body; the one given stays as it is. */
export const maskedBody = (body: JsonObject): JsonObject =>
  Object.fromEntries(Object.entries(body).map(([key, item]) => [key, field(key, item ?? null)]));
