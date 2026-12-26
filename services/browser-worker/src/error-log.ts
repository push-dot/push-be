/**
 * What an error may look like in a log or in Sentry: its type, its code, and the file and line of each frame.
 * Never its text: that can hold the value that caused it (a phone number, a line of a resume, a token).
 * core-api, gateway, code-api and browser-worker have the same file; a test in core-api compares them.
 */

import { maskSensitiveNumbers } from "../../../packages/contracts/src/sensitive-numbers.ts";

export type ErrorDetail = { type: string; code: string; at: Array<string> };

const NAME = /^[A-Za-z_$][\w$]{0,63}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
// HttpError codes, ECONNRESET and the like: a fixed word, not text.
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const FRAME = /^\s*at (?:async )?(?:([\w$.<>]{1,80}) )?.*?([\w@-][\w.@-]*\.(?:[cm]?[jt]sx?|(?:js)?bundle):\d+:\d+)\)?$/;
const MAX_FRAMES = 40;

type Fields = { name?: unknown; code?: unknown; constraint?: unknown; table?: unknown };

const hasFields = (value: unknown): value is Fields => typeof value === "object" && value !== null;

const field = (error: unknown, key: keyof Fields, shape: RegExp): string => {
  if (!hasFields(error)) {return "";}
  const value = error[key];
  return typeof value === "string" && shape.test(value) ? value : "";
};

export const typeOf = (error: unknown): string =>
  error instanceof Error ? field(error, "name", NAME) || "Error" : `thrown ${typeof error}`;

/** The SQLSTATE with its constraint and table, or the error's own code word; else empty. */
export const codeOf = (error: unknown): string => {
  const sqlstate = field(error, "code", SQLSTATE);
  if (!sqlstate) {return field(error, "code", CODE);}
  const [constraint, table] = [field(error, "constraint", SCHEMA_NAME), field(error, "table", SCHEMA_NAME)];
  return [sqlstate, constraint && `constraint=${constraint}`, table && `table=${table}`].filter(Boolean).join(" ");
};

/** The places of a stack. Its text comes before the frames and is cut off first, so a value that looks like a frame stays out. */
export const placesOf = (stack: string, text = ""): Array<string> => {
  const start = text ? stack.indexOf(text) : -1;
  return stack.slice(start < 0 ? 0 : start + text.length).split("\n")
    .flatMap((line) => {
      const [, name, place] = FRAME.exec(line) ?? [];
      return place ? [name ? `${name} ${place}` : place] : [];
    }).slice(0, MAX_FRAMES);
};

export const errorDetail = (error: unknown): ErrorDetail => ({
  type: typeOf(error),
  code: codeOf(error),
  at: error instanceof Error ? placesOf(error.stack ?? "", error.message) : [],
});

/** One line for a console call: `TypeError at load index.js:10:5 < index.js:20:3`. */
export const errorForLog = (error: unknown): string => {
  const { type, code, at } = errorDetail(error);
  return [type, code, at.length > 0 ? `at ${at.join(" < ")}` : ""].filter(Boolean).join(" ");
};

// A trace or commit id in hex: its digit runs can read as a card or a registration number.
const HEX_ID = /(?<![0-9a-z])(?=[0-9]*[a-f])[0-9a-f]{16,}(?![0-9a-z])/g;

/** A log or report line with its sensitive numbers hidden and its ids as they were. */
export const maskForLog = (text: string): string => {
  const masked = maskSensitiveNumbers(text);
  if (masked === text || masked.length !== text.length) {return masked;}
  let out = masked;
  for (const { 0: id, index } of text.matchAll(HEX_ID)) {out = out.slice(0, index) + id + out.slice(index + id.length);}
  return out;
};

/** A JSON text with every string of it masked. */
export const maskedJson = (json: string): string =>
  JSON.stringify(JSON.parse(json, (_key, value: unknown) => (typeof value === "string" ? maskForLog(value) : value)));

/** What a console call writes: an error only as its places, anything else that is no text as JSON. */
const shown = (value: unknown): string => {
  if (typeof value === "string") {return maskForLog(value);}
  if (value instanceof Error) {return errorForLog(value);}
  try {
    return maskedJson(JSON.stringify(value) ?? "null");
  } catch {
    return "[not shown]";
  }
};

type Lines = Pick<Console, "log" | "info" | "warn" | "error">;
const masking = new WeakSet<Lines>();

/** Where every log line of a Worker is made: each service calls this once, when it starts. */
export const maskLogs = (target: Lines = console): void => {
  if (masking.has(target)) {return;}
  masking.add(target);
  for (const level of ["log", "info", "warn", "error"] as const) {
    const write = target[level].bind(target);
    target[level] = (...args: Array<unknown>): void => { write(...args.map((arg) => shown(arg))); };
  }
};
