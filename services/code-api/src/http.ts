/**
 * Error and JSON responses. The body matches the gateway and core-api:
 * `{ error: { code, message, requestId, details } }`.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SQLSTATE = /^[0-9A-Z]{5}$/;

/** Error text safe to log or store: a database error keeps only its SQLSTATE, constraint and table, never row values. */
export function errorForLog(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && SQLSTATE.test(error.code)) {
    const named: Array<string> = [];
    if ("constraint" in error && typeof error.constraint === "string") {named.push(`constraint=${error.constraint}`);}
    if ("table" in error && typeof error.table === "string") {named.push(`table=${error.table}`);}
    return ["database error " + error.code, ...named].join(" ");
  }
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export type Json = string | number | boolean | null | Array<Json> | JsonObject;

export interface JsonObject {
  [key: string]: Json;
}

export function isJson(value: unknown): value is Json {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {return true;}
  if (Array.isArray(value)) {return value.every(isJson);}
  if (typeof value === "object") {return Object.values(value).every(isJson);}
  return false;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every(isJson);
}

export class HttpError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function requestIdOf(request: Request): string {
  const rid = request.headers.get("x-request-id") || "";
  return /^[A-Za-z0-9._:-]{1,128}$/.test(rid) ? rid : "req_" + crypto.randomUUID();
}

export function jsonResponse(status: number, body: unknown, rid: string, contentType = "application/json; charset=utf-8"): Response {
  const text = JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      "content-type": contentType,
      "content-length": String(new TextEncoder().encode(text).byteLength),
      "x-request-id": rid,
    },
  });
}

export function data(status: number, value: unknown, rid: string): Response {
  return jsonResponse(status, { data: value }, rid);
}

export function errorResponse(status: number, code: string, message: string, rid: string, details: unknown = null): Response {
  return jsonResponse(status, { error: { code, message, requestId: rid, details } }, rid);
}

export function errorOf(err: HttpError, rid: string): Response {
  return errorResponse(err.status, err.code, err.message, rid, err.details);
}

export function fieldError(field: string, message: string): HttpError {
  return new HttpError(400, "VALIDATION_ERROR", message, { field });
}

export function parseUuid(value: string): string | null {
  return UUID_RE.test(value) ? value.toLowerCase() : null;
}

