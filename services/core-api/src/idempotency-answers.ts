import { isUnique, takenBy, one, query } from "./db.ts";
import { HttpError, errorOf, errorResponse, parseUuid, uuid5Url } from "./http.ts";
import type { Ctx } from "./types.ts";
import { errorForLog } from "./error-log.ts";
import { SOURCE_UPLOAD_BODY_CAP } from "./routes/sources.ts";
import { isMultipart, rawUploadFingerprint, readCapped } from "./upload-body.ts";
import { dispatch } from "./dispatch.ts";
import { ignored } from "./ignored.ts";

const notKept = (rid: string): Response => errorResponse(409, "IDEMPOTENCY_CONFLICT", "the request was carried out, its answer was not kept", rid);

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
    ignored("tried once more below, which logs a failure");
  }
  try {
    await write(status, body, headers);
    return;
  } catch (error) {
    console.error(`idempotency answer not kept: ${errorForLog(error)}`);
  }
  const refusal = notKept(ctx.rid);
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

const PENDING_MS = 5 * 60 * 1000;

export async function idempotent(ctx: Ctx, path: string, route: (ctx: Ctx, path: string) => Promise<Response> = dispatch, tookOver = false, unrecorded?: () => Promise<void>): Promise<Response> {
  const key = parseUuid(ctx.request.headers.get("idempotency-key") || "");
  if (!key) {
    return errorResponse(400, "VALIDATION_ERROR", "must be a UUID", ctx.rid, { field: "Idempotency-Key" });
  }
  const requestBytes = path === "/api/v1/sources"
    ? await readCapped(ctx.request, SOURCE_UPLOAD_BODY_CAP)
    : new Uint8Array(await ctx.request.arrayBuffer());
  const requestHash = path === "/api/v1/sources" && !isMultipart(ctx.request)
    ? await sha256Bytes(rawUploadFingerprint(ctx.request, await sha256Bytes(requestBytes)))
    : await sha256Bytes(requestBytes);
  const live: Ctx = {
    ...ctx,
    rowId: await uuid5Url(`push:row:${ctx.user.id}:${path}:${key}`),
    request: new Request(ctx.request.url, {
      method: ctx.request.method,
      headers: ctx.request.headers,
      body: requestBytes.slice(),
      signal: ctx.request.signal,
    }),
  };
  const id = crypto.randomUUID();
  let inserted = false;
  try {
    const row = await one(ctx.deps.query,
      "INSERT INTO idempotency_keys (id, user_id, method, path, key, request_hash, created_at) VALUES ($1,$2,'POST',$3,$4,$5,$6) ON CONFLICT (user_id, method, path, key) DO NOTHING RETURNING id",
      [id, ctx.user.id, path, key, requestHash, ctx.now.toISOString()]);
    inserted = Boolean(row);
  } catch (error) {
    if (!isUnique(error)) {
      await unrecorded?.();
      throw error;
    }
  }
  if (!inserted) {
    const existing = await one(ctx.deps.query,
      "SELECT id, request_hash, response_status, response_body, response_headers, created_at FROM idempotency_keys WHERE user_id = $1 AND method = 'POST' AND path = $2 AND key = $3",
      [ctx.user.id, path, key]);
    // The first try failed and released the key in between.
    if (!existing) {
      return errorResponse(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict", ctx.rid);
    }
    const pending = (existing.response_status === null || existing.response_status === undefined);
    const stale = pending && String(existing.request_hash) === requestHash && ctx.now.getTime() - Date.parse(String(existing.created_at)) > PENDING_MS;
    if (stale) {
      await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [String(existing.id)]);
      return idempotent(live, path, route, true, unrecorded);
    }
    if (String(existing.request_hash) !== requestHash || pending) {
      return errorResponse(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict", ctx.rid);
    }
    const headers = new Headers();
    const stored = parseHeaders(existing.response_headers);
    for (const [name, value] of stored) {headers.set(name, value);}
    if (![...headers.keys()].some((name) => name.toLowerCase() === "content-type")) {
      headers.set("content-type", "application/json; charset=utf-8");
    }
    const payload = bodyOf(existing.response_body);
    const status = Number(existing.response_status);
    if (status === 204 || status === 205 || status === 304) {
      return new Response(null, { status, headers });
    }
    const replay = typeof payload === "string" ? payload : new Uint8Array(payload);
    return new Response(replay, { status, headers });
  }
  let response: Response;
  try {
    response = await route(live, path);
  } catch (error) {
    // An earlier run of this key, taken over or failed and released, had already written the row.
    if ((tookOver && isUnique(error)) || takenBy(error, live.rowId ?? "")) {
      const refusal = notKept(ctx.rid);
      await keepAnswer(ctx, id, refusal.status, new Uint8Array(await refusal.clone().arrayBuffer()), [...refusal.headers.entries()]);
      return refusal;
    }
    await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [id]);
    // A 5xx goes on to handle(), which answers it and leaves its trace.
    if (error instanceof HttpError && error.status < 500) {return errorOf(error, ctx.rid);}
    throw error;
  }
  if (response.status < 200 || response.status >= 300) {
    await query(ctx.deps.query, "DELETE FROM idempotency_keys WHERE id = $1 AND response_status IS NULL", [id]);
    return response;
  }
  if (response.status === 204 || response.status === 205 || response.status === 304) {
    await keepAnswer(ctx, id, response.status, new Uint8Array(), [...response.headers.entries()]);
    return new Response(null, { status: response.status, headers: response.headers });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  await keepAnswer(ctx, id, response.status, bytes, [...response.headers.entries()]);
  return new Response(bytes, { status: response.status, headers: response.headers });
}
