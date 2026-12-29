import { terms15Apply } from "../../code-api/src/terms.ts";
import { errorForLog } from "./error-log.ts";
import { query } from "./db.ts";
import { langOf } from "./reply-lang.ts";
import type { Ctx, UserRow } from "./types.ts";

const SET_LOCALE = "UPDATE users SET locale = $2 WHERE id = $1 AND NOT locale_chosen";
const SET_TIME_ZONE = "UPDATE users SET time_zone = $2 WHERE id = $1";
const ZONE = /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/;

const zoneOf = (header: string | null): string | null => {
  const zone = header?.trim() ?? "";
  if (!ZONE.test(zone)) {return null;}
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};

/** Keeps the language and the time zone of the push-bot app, for work that later runs without a request.
 *  A language picked in the settings stays. A failed write never fails the request. */
export const rememberDevice = async (ctx: Omit<Ctx, "user">, user: UserRow): Promise<UserRow> => {
  const { headers } = ctx.request;
  if (headers.get("x-client-app")?.trim().toLowerCase() !== "push-bot" || user.accountType === "EMPLOYER") {return user;}
  const next = { ...user };
  try {
    const locale = langOf(headers.get("accept-language"), user.locale);
    if (locale !== langOf(null, user.locale)) {
      const saved = await query(ctx.deps.query, SET_LOCALE, [user.id, locale]);
      if (saved.rowCount) {next.locale = locale;}
    }
    const zone = terms15Apply(user.termsVersion ?? null, ctx.env, ctx.now) ? zoneOf(headers.get("x-time-zone")) : null;
    if (zone && zone !== user.timeZone) {
      await query(ctx.deps.query, SET_TIME_ZONE, [user.id, zone]);
      next.timeZone = zone;
    }
  } catch (error) {
    console.error(`language or time zone not saved: ${errorForLog(error)}`);
  }
  return next;
};
