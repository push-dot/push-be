import type { Query } from "./handler.ts";

const DEFAULT_DELAYS_MS = [100, 400];

const ABORT_MESSAGES = [
  "server shutting down",
  "terminating connection due to administrator command",
];

const CONNECTION_LOST_MESSAGES = [
  "connection terminated",
  "econnreset",
  "fetch failed",
  "error connecting to database",
];

const messageOf = (error: unknown): string => {
  if (typeof error !== "object" || error === null || !("message" in error)) {return "";}
  return typeof error.message === "string" ? error.message : "";
};

const codeOf = (error: unknown): string => {
  if (typeof error !== "object" || error === null || !("code" in error)) {return "";}
  return typeof error.code === "string" ? error.code : "";
};

const isReadOnly = (text: string): boolean => /^\s*select/i.test(text);

const isRetryable = (error: unknown, text: string): boolean => {
  if (typeof error !== "object" || error === null) {return false;}
  const message = messageOf(error);
  if (codeOf(error) === "57P01") {return true;}
  if (ABORT_MESSAGES.some((part) => message.includes(part))) {return true;}
  if (!isReadOnly(text)) {return false;}
  const lowered = message.toLowerCase();
  return CONNECTION_LOST_MESSAGES.some((part) => lowered.includes(part));
};

export const withNeonRetry = (
  query: Query,
  options?: { delaysMs?: Array<number>; sleep?: (ms: number) => Promise<void> },
): Query => {
  const delays = options?.delaysMs ?? DEFAULT_DELAYS_MS;
  const sleep = options?.sleep
    ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  return async (text, params) => {
    let retries = 0;
    for (;;) {
      try {
        return await query(text, params);
      } catch (error) {
        if (!isRetryable(error, text) || retries >= delays.length) {throw error;}
        retries += 1;
        const code = typeof error === "object" && error !== null ? codeOf(error) : "";
        const message = typeof error === "object" && error !== null ? messageOf(error) : "";
        console.warn(JSON.stringify({ dbRetry: retries, code, message }));
        await sleep(delays[retries - 1]);
      }
    }
  };
};