import { HttpError, fieldError } from "./http.ts";
import { isJsonObject } from "./json.ts";
import type { CoreEnv } from "./types.ts";

/** The wording of push-fe @push/shared; a new wording is a new version. */
export const APPLY_CONSENT_VERSION = "1.0";

const APPLY = /^\/api\/v1\/postings\/([^/]+)\/apply$/;

const consentRequired = (env: CoreEnv, postingId: string, locale: string): HttpError => {
  const ask = locale.toLowerCase().startsWith("en") ? "Please apply on the web." : "웹에서 지원해 주세요.";
  const web = (env.PERSONAL_WEB_ORIGIN || "https://push.devcyjoon.tech").replace(/\/+$/, "");
  return new HttpError(403, "APPLY_CONSENT_REQUIRED", `${ask} ${web}/postings/${postingId}`, { version: APPLY_CONSENT_VERSION });
};

/** The consent's version, or null when an older client sent none and it is not required yet. */
export const applyConsentOf = (value: unknown, env: CoreEnv, postingId: string, locale: string): string | null => {
  if (value === undefined && env.APPLY_CONSENT_REQUIRED !== "true") {return null;}
  if (!isJsonObject(value) || value.agreed !== true) {throw consentRequired(env, postingId, locale);}
  if (value.version !== APPLY_CONSENT_VERSION) {throw fieldError("companyConsent.version", "unknown version");}
  return value.version;
};

/** The consent is the user's own tick, so an agent's request may never carry it. */
export const refuseAgentApply = async (request: Request, path: string, env: CoreEnv): Promise<void> => {
  const match = request.method === "POST" ? APPLY.exec(path) : null;
  if (!match) {return;}
  const body: unknown = env.APPLY_ON_WEB_ONLY === "true" ? null : await request.clone().json().catch(() => null);
  if (env.APPLY_ON_WEB_ONLY === "true" || (isJsonObject(body) && "companyConsent" in body)) {
    throw consentRequired(env, match[1], "ko");
  }
};
