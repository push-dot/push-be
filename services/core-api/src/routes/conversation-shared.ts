import { HttpError, requireUuid } from "../http.ts";
import type { JsonObject } from "../json.ts";

export const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

export function forbidExtra(body: JsonObject, allowed: Array<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  }
}

export const optionalUuid = (value: unknown, field: string): string | null => {
  if ((value === null || value === undefined)) {return null;}
  return requireUuid(String(value), field);
};

export const memberOfCaller = (companyExpr: string, userParam: string): string =>
  `${companyExpr} IS NOT NULL AND ${companyExpr} = (SELECT company_id FROM company_members WHERE user_id = ${userParam})`;
