import type { Query } from "../db.ts";
import { HttpError, fieldError } from "../http.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { ringFromEnv } from "../vault/crypto.ts";
import type { KekSource } from "../vault/crypto.ts";
import { normalizeDomain } from "../vault/guards.ts";
import { forbidExtra } from "./conversation-shared.ts";
import { isJsonObject, textOf } from "./recruiting-shared.ts";

export const LIST_LIMIT = 200;

export const KINDS = ["login", "otp", "secret"] as const;
export const MODES = ["persistent", "ephemeral"] as const;
export type SecretKind = (typeof KINDS)[number];

export const notFound = (): HttpError => new HttpError(404, "REQUEST_NOT_FOUND", "request not found");
export const refused = (): HttpError => new HttpError(400, "SECRET_KIND_REFUSED", "this kind of value cannot be saved here");

export const inTransaction = (ctx: Ctx) => ctx.deps.transaction ?? (<T>(work: (q: Query) => Promise<T>) => work(ctx.deps.query));

export const kekOf = (ctx: Ctx): KekSource => ringFromEnv(ctx.env) ?? ctx.env.VAULT_MASTER_KEY;

export const oneOf = <T extends string>(allowed: ReadonlyArray<T>, value: unknown, field: string): T => {
  const found = allowed.find((item) => item === value);
  if (!found) {throw fieldError(field, `must be one of ${allowed.join(", ")}`);}
  return found;
};

export const jsonOf = (value: unknown): JsonObject => {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return {}; }
  }
  return isJsonObject(raw) ? raw : {};
};

type Site = { domain: string; name: string };

export const siteOf = (raw: unknown, field: string): Site | null => {
  if (raw === null || raw === undefined) {return null;}
  if (!isJsonObject(raw)) {throw fieldError(field, "must be an object");}
  forbidExtra(raw, ["domain", "name"]);
  if (typeof raw.domain !== "string") {throw fieldError(`${field}.domain`, "must be a site domain");}
  const domain = normalizeDomain(raw.domain);
  if (!domain) {throw fieldError(`${field}.domain`, "must be a site domain");}
  const name = raw.name === undefined || raw.name === null ? domain : textOf(raw.name, `${field}.name`, 1, 80);
  return { domain, name };
};

export const siteJson = (site: Site | null): JsonObject | null => (site ? { domain: site.domain, name: site.name } : null);

export const payloadSite = (payload: JsonObject): Site | null => {
  const raw = payload.site;
  if (!isJsonObject(raw) || typeof raw.domain !== "string") {return null;}
  return { domain: raw.domain, name: typeof raw.name === "string" ? raw.name : raw.domain };
};
