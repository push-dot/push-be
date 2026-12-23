import { HttpError } from "./http.ts";
import type { CoreEnv } from "./types.ts";

type Switch = "BOT_CHECKS_ENABLED" | "MEMORY_TIDY_ENABLED" | "COMPANY_MAIL_ENABLED" | "PROJECT_RUNS_ENABLED" | "OWN_CODE_KEYS_ENABLED" | "REAL_POSTINGS_ENABLED";

/** Off on production until the switch is "true"; on in development and on staging. */
export const switchedOff = (env: Pick<CoreEnv, "APP_ENV" | Switch>, name: Switch): boolean =>
  (env.APP_ENV || "production") !== "development" && env[name] !== "true";

/** The same setting as the AI host's site_writes_off(): the Bot neither logs in nor writes on outside sites until it is "true". */
export const siteWritesOff = (env: Pick<CoreEnv, "BOT_SITE_ACTIONS_ENABLED">): boolean => env.BOT_SITE_ACTIONS_ENABLED !== "true";

// What only a login needs: the secure input card, its answer and a kept site session.
const SITE_WRITES: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/api\/v1\/vault\/secrets$/ },
  { method: "POST", path: /^\/api\/v1\/internal\/vault\/requests$/ },
  { method: "PUT", path: /^\/api\/v1\/internal\/vault\/site-sessions\/[^/]+$/ },
];

// Only the requests that create something. Reading and deleting stay open, so an app that shows
// these screens keeps working.
const CREATES: ReadonlyArray<{ method: string; path: RegExp; name: Switch }> = [
  { method: "POST", path: /^\/api\/v1\/bots\/[^/]+\/routines$/, name: "BOT_CHECKS_ENABLED" },
  { method: "PATCH", path: /^\/api\/v1\/routines\/[^/]+$/, name: "BOT_CHECKS_ENABLED" },
  { method: "PUT", path: /^\/api\/v1\/bots\/[^/]+\/event-triggers$/, name: "BOT_CHECKS_ENABLED" },
  { method: "POST", path: /^\/api\/v1\/me\/check-feedback$/, name: "BOT_CHECKS_ENABLED" },
  { method: "POST", path: /^\/api\/v1\/me\/company-verification(\/email)?$/, name: "COMPANY_MAIL_ENABLED" },
  { method: "POST", path: /^\/api\/v1\/projects\/(blueprints\/)?[^/]+\/runs$/, name: "PROJECT_RUNS_ENABLED" },
];

export const refuseSwitchedOff = (env: CoreEnv, method: string, path: string): void => {
  const asked = (route: { method: string; path: RegExp }): boolean => route.method === method && route.path.test(path);
  const hit = CREATES.find(asked);
  if ((hit && switchedOff(env, hit.name)) || (siteWritesOff(env) && SITE_WRITES.some(asked))) {throw new HttpError(403, "FEATURE_DISABLED", "this feature is not available yet");}
};
