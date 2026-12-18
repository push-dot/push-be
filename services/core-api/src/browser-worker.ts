/** Calls the Cloudflare browser-worker for a user's live view (J-31).
 *
 * The raw Live View URL is a credential, so it only ever travels server to server. The app
 * receives a core-signed, 60 second, one-time viewer URL instead.
 */

import { isJsonObject } from "./json.ts";
import type { CoreEnv } from "./types.ts";

const enc = new TextEncoder();

const hex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy));
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

export type BrowserWorkerEnv = Pick<
  CoreEnv,
  "BROWSER_WORKER" | "BROWSER_WORKER_ORIGIN" | "BROWSER_WORKER_HMAC_SECRET"
>;

export async function browserWorkerLiveView(
  env: BrowserWorkerEnv,
  userId: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  nowMs: number = Date.now(),
): Promise<string | null> {
  const secret = (env.BROWSER_WORKER_HMAC_SECRET || "").trim();
  const origin = (env.BROWSER_WORKER_ORIGIN || "").trim();
  if (!secret || (!env.BROWSER_WORKER && !origin)) {return null;}
  const path = "/session/live-view";
  const body = "{}";
  const ts = String(Math.floor(nowMs / 1000));
  const bodySha256 = await sha256Hex(enc.encode(body));
  const message = [ts, "POST", path, "", userId, bodySha256].join("\n");
  const signature = await hmacHex(secret, message);
  const headers = new Headers({
    "content-type": "application/json",
    "x-push-browser-ts": ts,
    "x-push-browser-user": userId,
    "x-push-browser-sig": signature,
    "x-push-browser-body-sha256": bodySha256,
  });
  const request = new Request(`https://browser-worker.internal${path}`, {
    method: "POST",
    headers,
    body,
  });
  const response = env.BROWSER_WORKER
    ? await env.BROWSER_WORKER.fetch(request)
    : await fetchImpl(new Request(`${origin.replace(/\/$/, "")}${path}`, request));
  if (!response.ok) {return null;}
  const payload: unknown = await response.json().catch(() => null);
  const url = isJsonObject(payload) && typeof payload.url === "string" ? payload.url : "";
  return url.startsWith("https://") ? url : null;
}