/** A value JSON.parse returns and a json/jsonb column decodes to. */
export type Json = string | number | boolean | null | Array<Json> | JsonObject;

export interface JsonObject {
  [key: string]: Json;
}

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Narrows an external payload (a JSON body, a jsonb column) to a JSON object. */
export const asJsonObject = (value: unknown): JsonObject => (isJsonObject(value) ? value : {});
