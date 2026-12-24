import { codeOff } from "../../code-api/src/plan.ts";
import { agreedTerms } from "../../code-api/src/terms.ts";
import { query } from "./db.ts";
import { HttpError } from "./http.ts";
import { terms14Apply } from "./terms-versions.ts";
import type { CoreEnv, Ctx, UserRow } from "./types.ts";

/** What the terms rule reads of a request. */
type Asking = Pick<Ctx, "env" | "now"> & { user: Pick<UserRow, "termsVersion"> };

type Switch = "BOT_CHECKS_ENABLED" | "MEMORY_TIDY_ENABLED" | "COMPANY_MAIL_ENABLED" | "PROJECT_RUNS_ENABLED" | "OWN_CODE_KEYS_ENABLED" | "REAL_POSTINGS_ENABLED";

/** Off on production until the switch is "true"; on in development and on staging. */
export const switchedOff = (env: Pick<CoreEnv, "APP_ENV" | Switch>, name: Switch): boolean =>
  (env.APP_ENV || "production") !== "development" && env[name] !== "true";

/** The same setting as the AI host's site_writes_off(): the Bot neither logs in nor writes on outside sites until it is "true". */
export const siteWritesOff = (env: Pick<CoreEnv, "BOT_SITE_ACTIONS_ENABLED">): boolean => env.BOT_SITE_ACTIONS_ENABLED !== "true";

/** Whether terms 1.4 apply to the signed-in user. What they describe is on only when its switch is on and this is true. */
export const termsApply = (ctx: Asking): boolean => terms14Apply(ctx.user.termsVersion ?? null, ctx.env, ctx.now);

// Without it no run on Push credits can start.
const hasRunKeys = (env: CoreEnv): boolean => env.APP_ENV === "development" || Boolean(env.OPENROUTER_PROVISIONING_KEY?.trim());

/** Whether this user can open a Code session; if not, opening one is refused with CODE_UNAVAILABLE. */
export const codeEnabled = (ctx: Asking): boolean => !codeOff(ctx.env) && hasRunKeys(ctx.env) && termsApply(ctx);

/** The same for a request without a signed-in user, about the user it belongs to. */
export const termsApplyTo = async (ctx: Pick<Ctx, "env" | "now" | "deps">, userId: string): Promise<boolean> =>
  terms14Apply(await agreedTerms(async (text, params) => (await query(ctx.deps.query, text, params)).rows, userId), ctx.env, ctx.now);

/** The same for a job over all users, as SQL on the column that holds the user. A waiting row of another user stays as it is. */
export const termsSql = (env: CoreEnv, now: Date, userId: string): string => {
  // True without any agreement: the effective day has started, or a development server has no date.
  if (terms14Apply(null, env, now)) {return "TRUE";}
  return `EXISTS (SELECT 1 FROM user_consents terms WHERE terms.user_id = ${userId} AND terms.age14_at IS NOT NULL
    AND CASE WHEN terms.terms_version ~ '^[0-9]{1,4}\\.[0-9]{1,4}$' THEN string_to_array(terms.terms_version, '.')::int[] >= '{1,4}' ELSE FALSE END)`;
};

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

export const refuseSwitchedOff = (ctx: Asking, method: string, path: string): void => {
  const { env } = ctx;
  const asked = (route: { method: string; path: RegExp }): boolean => route.method === method && route.path.test(path);
  const hit = CREATES.find(asked);
  const off = hit && (switchedOff(env, hit.name) || (hit.name === "BOT_CHECKS_ENABLED" && !termsApply(ctx)));
  if (off || (siteWritesOff(env) && SITE_WRITES.some(asked))) {throw new HttpError(403, "FEATURE_DISABLED", "this feature is not available yet");}
};
