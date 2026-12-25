/**
 * What an error may look like in a log or in Sentry: its type, its code, and the file and line of each frame.
 * Never its text: that can hold the value that caused it (a phone number, a line of a resume, a token).
 * core-api, gateway, code-api and browser-worker have the same file; a test in core-api compares them.
 */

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
