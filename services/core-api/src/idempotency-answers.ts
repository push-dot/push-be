import { query } from "./db.ts";
import { errorResponse } from "./http.ts";
import type { Ctx } from "./types.ts";
import { errorForLog } from "./error-log.ts";

/**
 * Stores the answer of a request that was carried out. A key left pending runs again after PENDING_MS, so
 * an answer that cannot be stored is replaced by a small refusal: the client still receives the result now,
 * and a later retry gets the conflict instead of doing the thing twice.
 */
export async function keepAnswer(ctx: Ctx, id: string, status: number, body: Uint8Array, headers: Array<[string, string]>): Promise<void> {
  const write = (kept: number, bytes: Uint8Array, named: Array<[string, string]>) => query(ctx.deps.query,
    "UPDATE idempotency_keys SET response_status = $2, response_body = $3, response_headers = $4::jsonb WHERE id = $1",
    [id, kept, bytes, JSON.stringify(named)]);
  try {
    await write(status, body, headers);
    return;
  } catch {
    // Once more below: most failures of one statement pass.
  }
  try {
    await write(status, body, headers);
    return;
  } catch (error) {
    console.error(`idempotency answer not kept: ${errorForLog(error)}`);
  }
  const refusal = errorResponse(409, "IDEMPOTENCY_CONFLICT", "the request was carried out, its answer was not kept", ctx.rid);
  try {
    await write(refusal.status, new Uint8Array(await refusal.arrayBuffer()), [...refusal.headers.entries()]);
  } catch (error) {
    console.error(`idempotency key left open: ${errorForLog(error)}`);
  }
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const buf = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseHeaders(value: unknown): Array<[string, string]> {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(raw)) {return [];}
  return raw.filter((item: unknown): item is Array<unknown> => Array.isArray(item) && item.length >= 2).map((item): [string, string] => [String(item[0]), String(item[1])]);
}

export function bodyOf(value: unknown): Uint8Array | string {
  if (value instanceof Uint8Array) {return value;}
  if (typeof value === "string") {
    if (value.startsWith(String.raw`\x`)) {
      const hex = value.slice(2);
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) {out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);}
      return out;
    }
    return value;
  }
  return "";
}
