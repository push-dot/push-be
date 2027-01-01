/**
 * After a staging deploy, with one throwaway account that is deleted at the end: the signed internal Code check
 * (RUN_INTERNAL=true), then one bot message read to its end and the response and cancel check of R-05 (RUN_BOT=true).
 * Env: STAGING_GATEWAY_ORIGIN, DATABASE_URL, CODE_HMAC_SECRET (internal check). This log is public.
 */

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";

import { applyCodeHeaders, signCodeRequest } from "../../code-api/src/hmac.ts";
import type { CodeSignInput } from "../../code-api/src/hmac.ts";
import { ignored } from "../src/ignored.ts";
import { createAccount, deleteAccount } from "./staging-account.ts";
import type { Db } from "./staging-account.ts";

export type SseFrame = { id?: string; event?: string; data: string };

export type SmokeDeps = {
  fetch: typeof fetch;
  origin: string;
  token: string;
  log?: (line: string) => void;
};

const PROMPT = "staging smoke: count slowly from 1 to 200, one number per line.";

export const parseSse = (text: string): Array<SseFrame> => {
  const frames: Array<SseFrame> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let id: string | undefined;
    let event: string | undefined;
    const data: Array<string> = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) {continue;}
      const at = line.indexOf(":");
      const field = at < 0 ? line : line.slice(0, at);
      const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
      if (field === "id") {id = value;}
      else if (field === "event") {event = value;}
      else if (field === "data") {data.push(value);}
    }
    if (id !== undefined || data.length > 0) {frames.push({ id, event, data: data.join("\n") });}
  }
  return frames;
};

export const frameType = (frame: SseFrame): string => {
  try {
    const body = JSON.parse(frame.data) as { type?: unknown };
    if (typeof body.type === "string") {return body.type;}
  } catch {
    ignored("a data line that is not JSON still has its SSE event name");
  }
  return frame.event ?? "";
};

const readUntil = async (
  response: Response,
  done: (text: string) => boolean,
  timeoutMs: number,
): Promise<string> => {
  const reader = response.body?.getReader();
  if (!reader) {return "";}
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = "";
  try {
    while (Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) {break;}
      text += decoder.decode(chunk.value, { stream: true });
      if (done(text)) {break;}
    }
  } finally {
    await reader.cancel().catch(() => ignored("the stream is closed already"));
  }
  return text;
};

/** The status of the newest turn in the transcript. */
async function turnStatus(fetchImpl: typeof fetch, base: string, headers: RequestInit["headers"]): Promise<string | undefined> {
  const transcript = await fetchImpl(`${base}/bots/push/transcript?limit=1`, { headers });
  const payload = await transcript.json().catch(() => ({})) as {
    data?: { items?: Array<{ status?: string }> } | Array<{ status?: string }>;
  };
  const items = Array.isArray(payload.data) ? payload.data : payload.data?.items ?? [];
  return items[0]?.status;
}

export const runSmoke = async ({ fetch: fetchImpl, origin, token, log = console.log }: SmokeDeps) => {
  const base = `${origin.replace(/\/+$/, "")}/api/v1`;
  const headers = new Headers(headersFor(token));
  await fetchImpl(`${base}/me/consents`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ aiTransfer: true, aiTransferVersion: "2.0" }),
  }).catch(() => ignored("a missing consent shows in the answer of the next request"));

  const started = await fetchImpl(`${base}/bots/push/messages/stream`, {
    method: "POST",
    headers: new Headers({ ...Object.fromEntries(headers), "Idempotency-Key": crypto.randomUUID() }),
    body: JSON.stringify({ text: PROMPT }),
  });
  if (started.status !== 200) {
    throw new Error(`POST /bots/push/messages/stream HTTP ${started.status}: ${(await started.text()).slice(0, 500)}`);
  }
  const text = await readUntil(
    started,
    (soFar) => parseSse(soFar).some((frame) => ["token", "done", "error", "cancelled"].includes(frameType(frame))),
    45_000,
  );
  const types = parseSse(text).map(frameType);
  if (types.includes("error")) {throw new Error(`error frame in smoke stream: ${text.slice(-500)}`);}
  if (!types.includes("token") && !types.includes("done")) {
    throw new Error(`no response frame from smoke stream: ${text.slice(-500)}`);
  }
  log("ok: smoke account received a bot response");

  const cancelled = await fetchImpl(`${base}/bots/push/stream/cancel`, { method: "POST", headers });
  const cancelBody = await cancelled.text();
  if (cancelled.status === 200) {
    const body = JSON.parse(cancelBody) as { data?: { status?: string } };
    if (body.data?.status !== "CANCELLED") {
      throw new Error(`cancel did not report CANCELLED: ${cancelBody.slice(0, 300)}`);
    }
    log("ok: active stream cancelled");
    return { cancelled: true };
  }
  if (cancelled.status !== 409) {
    throw new Error(`POST /bots/push/stream/cancel HTTP ${cancelled.status}: ${cancelBody.slice(0, 300)}`);
  }
  const status = await turnStatus(fetchImpl, base, headers);
  if (status !== "DONE" && status !== "CANCELLED") {
    throw new Error(`stream ended before cancel and transcript status is ${status ?? "unknown"}`);
  }
  log(`ok: stream already finished (${status}); cancel endpoint reachable`);
  return { cancelled: false };
};

const headersFor = (token: string): Record<string, string> => ({
  "User-Agent": "curl/8.5.0",
  Authorization: `Bearer ${token}`,
  "X-Client-App": "push-bot",
  "Content-Type": "application/json",
});

/** A new account has agreed to nothing: without these the Code check and the bot message are refused. */
async function agree(fetchImpl: typeof fetch, base: string, token: string): Promise<void> {
  const headers = headersFor(token);
  const legal = await fetchImpl(`${base}/legal`, { headers });
  const termsVersion = (await legal.json() as { data?: { version?: string } }).data?.version;
  const answers = [
    ["me/consents/terms", { age14: true, serviceTerms: true, privacy: true, marketing: false, termsVersion }],
    ["me/consents", { aiTransfer: true, aiTransferVersion: "2.0" }],
  ] as const;
  for (const [path, body] of answers) {
    const response = await fetchImpl(`${base}/${path}`, { method: "PUT", headers, body: JSON.stringify(body) });
    if (!response.ok) {throw new Error(`PUT /${path} HTTP ${response.status}`);}
  }
}

/** Signs POST /api/v1/internal/code/sessions like push-bot: staging gateway to code-api, no AI. */
async function checkInternalCode(fetchImpl: typeof fetch, origin: string, secret: string, userId: string): Promise<string> {
  const path = "/api/v1/internal/code/sessions";
  // No botId (FK to bots) and no prompt (would start the runner).
  const body = JSON.stringify({ userId, title: "Staging check" });
  const input: CodeSignInput = {
    ts: String(Math.floor(Date.now() / 1000)), method: "POST", path, query: "", audience: "internal",
    actAs: userId, plan: "PRO", idempotencyKey: `staging-check:${Date.now()}`, nonce: "", body,
  };
  const headers = new Headers({ "content-type": "application/json" });
  applyCodeHeaders(headers, input, await signCodeRequest(secret, input));
  const response = await fetchImpl(`${origin}${path}`, { method: "POST", headers, body });
  const payload = await response.json().catch(() => ({})) as { data?: { id?: string }; error?: { code?: string } };
  if (response.status === 201 && payload.data?.id) {return "internal code session created";}
  // Machines on the test server are closed unless a test opens them. That answer comes after the signature and the
  // terms were checked.
  if (response.status === 403 && payload.error?.code === "CODE_MACHINES_OFF") {
    return "internal code call signed and accepted, machines are closed";
  }
  throw new Error(`internal code session check failed: HTTP ${response.status} ${payload.error?.code ?? ""}`);
}

/** The body as text, also when the connection drops or times out in the middle of it. */
async function bodyText(response: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  try {
    for await (const chunk of response.body ?? []) {text += decoder.decode(chunk as Uint8Array, { stream: true });}
  } catch {
    ignored("what arrived before the drop counts, and the reconnect asks for the rest");
  }
  return text;
}

const ENDED = /"type"\s*:\s*"(done|error|cancelled)"/;
const linesWith = (text: string, pattern: RegExp, most: number): string =>
  text.split("\n").filter((line) => pattern.test(line)).slice(0, most).join("\n");

/** One message, read until the turn ends. Throws on a provider or credit failure, an error frame, or no done. */
async function checkBotMessage(fetchImpl: typeof fetch, base: string, token: string, limitMs = 170_000): Promise<void> {
  const headers = headersFor(token);
  const started = await fetchImpl(`${base}/bots/push/messages/stream`, {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ text: "staging smoke: reply with one short word." }),
    signal: AbortSignal.timeout(180_000),
  });
  if (started.status !== 200) {
    throw new Error(`POST /bots/push/messages/stream HTTP ${started.status}: ${(await started.text()).slice(0, 500)}`);
  }
  let text = await bodyText(started);
  // The gateway closes a stream after ~17 s without a terminal frame: ask again after the last id.
  const deadline = Date.now() + limitMs;
  let status = 200;
  while (!ENDED.test(text) && status !== 204 && Date.now() < deadline) {
    const last = text.match(/^id:.*$/gm)?.at(-1)?.slice(3).trim() ?? "0";
    const next = await fetchImpl(`${base}/bots/push/stream`,
      { headers: { ...headers, "Last-Event-ID": last }, signal: AbortSignal.timeout(60_000) });
    status = next.status;
    if (status !== 200 && status !== 204) {throw new Error(`GET /bots/push/stream HTTP ${status}`);}
    text += await bodyText(next);
  }
  if (!ENDED.test(text) && status === 204 && await turnStatus(fetchImpl, base, headers) === "DONE") {return;}
  if (/"cause"\s*:\s*"credit"/.test(text)) {
    throw new Error(`stream reported provider credit failure\n${linesWith(text, /credit|PROVIDER_ERROR|402/, 20)}`);
  }
  const errors = linesWith(text, /"type"\s*:\s*"error"/, 5);
  if (/"code"\s*:\s*"PROVIDER_ERROR"/.test(text)) {throw new Error(`PROVIDER_ERROR in stream\n${errors}`);}
  if (errors) {throw new Error(`error frame in stream\n${errors}`);}
  if (!/"type"\s*:\s*"done"/.test(text)) {throw new Error("stream ended without done");}
}

export type StagingDeps = {
  fetch: typeof fetch; db: Db; origin: string; log: (line: string) => void;
  internal: boolean; bot: boolean; codeSecret: string; limitMs?: number;
};

// Not the path test's "path-test-".
const SUBJECT = "bot-smoke-";

export async function runStagingSmoke(deps: StagingDeps): Promise<boolean> {
  const { db, log } = deps;
  const origin = deps.origin.replace(/\/+$/, "");
  if (!origin.includes("staging")) {
    log("refused: STAGING_GATEWAY_ORIGIN is not staging");
    return false;
  }
  if (deps.internal && !deps.codeSecret) {
    log("missing CODE_HMAC_SECRET");
    return false;
  }
  // The job has 8 minutes: the requests stop early enough to still delete the account.
  const limit = AbortSignal.timeout(deps.limitMs ?? 300_000);
  const fetchImpl: typeof fetch = (input, init) =>
    deps.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([limit, init.signal]) : limit });
  const subject = `${SUBJECT}${randomUUID()}`;
  let green = false;
  try {
    // A database error can carry the address of the database, so its text is not printed.
    const account = await createAccount(db, { subject, name: "bot smoke", plan: "PRO" })
      .catch(() => { throw new Error("the account could not be made"); });
    const base = `${origin}/api/v1`;
    await agree(fetchImpl, base, account.token);
    if (deps.internal) {
      const result = await checkInternalCode(fetchImpl, origin, deps.codeSecret, account.userId);
      log(`ok: ${result}`);
    }
    if (deps.bot) {
      await checkBotMessage(fetchImpl, base, account.token);
      log("ok: received done without credit/provider failure");
      await runSmoke({ fetch: fetchImpl, origin, token: account.token, log });
    }
    green = true;
  } catch (error) {
    log(`MISS ${error instanceof Error ? error.message : "the run stopped before its end"}`);
  } finally {
    if (!await deleteAccount(db, SUBJECT, subject, log)) {green = false;}
  }
  return green;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const sql = neon(databaseUrl);
  const green = await runStagingSmoke({
    fetch,
    db: async (text, params) => await sql.query(text, params) as Array<Record<string, unknown>>,
    origin: (process.env.STAGING_GATEWAY_ORIGIN ?? "").trim(),
    log: (line) => console.log(line),
    internal: process.env.RUN_INTERNAL === "true",
    bot: process.env.RUN_BOT === "true",
    codeSecret: (process.env.CODE_HMAC_SECRET ?? "").trim(),
  });
  process.exit(green ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
