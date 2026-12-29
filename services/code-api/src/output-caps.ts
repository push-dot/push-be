/**
 * Byte caps on our stored and streamed copy of a run's output. The agent
 * process itself is never limited: only what goes to code.code_events and the
 * live streams.
 */
import type { Json, JsonObject } from "./http.ts";
import type { EventKind } from "./types.ts";

export const MAX_EVENT_BYTES = 64 * 1024;
export const MAX_RUN_BYTES = 4 * 1024 * 1024;
const TRUNCATED_NOTE = "출력이 너무 많아 이후 내용은 저장하지 않았어요. 작업은 계속돼요.";
const TRUNCATED_NOTE_EN = "There was too much output, so the rest isn't saved. The work goes on.";

/** Always delivered, whatever the run total: they are small and end or steer a run. */
const CONTROL: ReadonlySet<EventKind> = new Set<EventKind>(["status", "done", "error", "cancelled", "publish_pending", "action_pending"]);

const enc = new TextEncoder();
export const jsonBytes = (value: unknown): number => enc.encode(JSON.stringify(value)).length;

/** Cut a string to at most `max` UTF-8 bytes without splitting a character. */
function cutBytes(text: string, max: number): string {
  const bytes = enc.encode(text);
  if (bytes.length <= max) {return text;}
  let end = Math.max(0, max);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {end -= 1;}
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** String leaves in a fixed walk order, so `rebuild` can put replacements back. */
function leaves(node: Json, out: Array<string>): Array<string> {
  if (typeof node === "string") {out.push(node);}
  else if (Array.isArray(node)) {for (const item of node) {leaves(item, out);}}
  else if (node !== null && typeof node === "object") {for (const item of Object.values(node)) {leaves(item, out);}}
  return out;
}

function rebuild(node: Json, next: Iterator<string>): Json {
  if (typeof node === "string") {const step = next.next();
    return typeof step.value === "string" ? step.value : "";}
  if (Array.isArray(node)) {return node.map((item) => rebuild(item, next));}
  if (node !== null && typeof node === "object") {
    const copy: JsonObject = {};
    for (const [key, item] of Object.entries(node)) {copy[key] = rebuild(item, next);}
    return copy;
  }
  return node;
}

/** Fit one payload into MAX_EVENT_BYTES by cutting its longest strings. Small payloads come back as-is. */
export function capPayload(payload: JsonObject, limit = MAX_EVENT_BYTES): JsonObject {
  if (jsonBytes(payload) <= limit) {return payload;}
  const texts = leaves(payload, []);
  const sizes = texts.map((text) => enc.encode(text).length);
  // room for the two marker keys, whose omittedBytes digits are not known yet
  const MARKER = 64;
  let omitted = 0;
  let current = payload;
  for (let guard = 0; guard < 64; guard += 1) {
    const excess = jsonBytes(current) + MARKER - limit;
    if (excess <= 0) {break;}
    const longest = sizes.indexOf(Math.max(...sizes));
    if (longest < 0 || sizes[longest] === 0) {break;}
    const cut = cutBytes(texts[longest] ?? "", Math.max(0, (sizes[longest] ?? 0) - excess));
    const size = enc.encode(cut).length;
    omitted += (sizes[longest] ?? 0) - size;
    texts[longest] = cut;
    sizes[longest] = size;
    const rebuilt = rebuild(payload, texts[Symbol.iterator]());
    if (rebuilt === null || typeof rebuilt !== "object" || Array.isArray(rebuilt)) {break;}
    current = rebuilt;
  }
  return { ...current, truncated: true, omittedBytes: omitted };
}

/** One per run. `admit` returns what to store and stream, or null to drop. */
export class RunOutputCap {
  private used = 0;
  private noted = false;
  private readonly maxRunBytes: number;
  private readonly maxEventBytes: number;
  private readonly english: boolean;
  constructor(maxRunBytes = MAX_RUN_BYTES, maxEventBytes = MAX_EVENT_BYTES, english = false) {
    this.maxRunBytes = maxRunBytes;
    this.maxEventBytes = maxEventBytes;
    this.english = english;
  }

  admit(kind: EventKind, payload: JsonObject): Array<{ kind: EventKind; payload: JsonObject }> {
    const capped = capPayload(payload, this.maxEventBytes);
    const size = jsonBytes(capped);
    // The assistant's reply is never dropped and does not count toward the run total.
    if (kind === "token") {return [{ kind, payload: capped }];}
    if (CONTROL.has(kind)) {
      this.used += size;
      return [{ kind, payload: capped }];
    }
    if (this.used + size <= this.maxRunBytes) {
      this.used += size;
      return [{ kind, payload: capped }];
    }
    if (this.noted) {return [];}
    this.noted = true;
    const note = { phase: "output_truncated", limitBytes: this.maxRunBytes, message: this.english ? TRUNCATED_NOTE_EN : TRUNCATED_NOTE };
    this.used += jsonBytes(note);
    return [{ kind: "status", payload: note }];
  }
}
