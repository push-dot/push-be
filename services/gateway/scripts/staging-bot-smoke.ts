/**
 * R-05: after a staging deploy, prove the smoke account can send a Bot message, receive a
 * response, and cancel the stream. Env: DEV_AUTH_TOKEN, STAGING_GATEWAY_ORIGIN (optional).
 */

import { pathToFileURL } from "node:url";
import { ignored } from "../src/ignored.ts";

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

export const runSmoke = async ({ fetch: fetchImpl, origin, token, log = console.log }: SmokeDeps) => {
  const base = `${origin.replace(/\/+$/, "")}/api/v1`;
  const headers = new Headers({
    "User-Agent": "curl/8.5.0",
    Authorization: `Bearer ${token}`,
    "X-Client-App": "push-bot",
    "Content-Type": "application/json",
  });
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
  const transcript = await fetchImpl(`${base}/bots/push/transcript?limit=1`, { headers });
  const payload = await transcript.json().catch(() => ({})) as {
    data?: { items?: Array<{ status?: string }> } | Array<{ status?: string }>;
  };
  const items = Array.isArray(payload.data) ? payload.data : payload.data?.items ?? [];
  const status = items[0]?.status;
  if (status !== "DONE" && status !== "CANCELLED") {
    throw new Error(`stream ended before cancel and transcript status is ${status ?? "unknown"}`);
  }
  log(`ok: stream already finished (${status}); cancel endpoint reachable`);
  return { cancelled: false };
};

const main = async (): Promise<void> => {
  const token = (process.env.DEV_AUTH_TOKEN ?? "").trim();
  if (!token) {
    console.error("missing DEV_AUTH_TOKEN");
    process.exit(1);
  }
  const origin = (process.env.STAGING_GATEWAY_ORIGIN ?? "https://push-be-staging.youngjoon568.workers.dev").trim();
  try {
    await runSmoke({ fetch, origin, token });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}