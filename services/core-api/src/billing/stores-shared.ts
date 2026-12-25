import { HttpError } from "../http.ts";

type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export const notConfigured = (message: string): HttpError => new HttpError(503, "BILLING_MISCONFIGURED", message);

export const bytesOf = (input: string): Uint8Array => {
  const pad = input.replaceAll('-', "+").replaceAll('_', "/");
  const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {out[i] = bin.charCodeAt(i);}
  return out;
};

export const jsonOf = (bytes: Uint8Array): JsonObject => {
  const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isJsonObject(body)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid store payload");}
  return body;
};

export const invalidSignature = (): HttpError => new HttpError(400, "VALIDATION_ERROR", "invalid webhook signature");

export const invalidPurchase = (): HttpError => new HttpError(400, "VALIDATION_ERROR", "purchase is not valid");

export const readStore = async (res: Response): Promise<JsonObject> => {
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "store request failed");}
  const body: unknown = await res.json();
  if (!isJsonObject(body)) {throw new HttpError(502, "PROVIDER_ERROR", "store request failed");}
  return body;
};
