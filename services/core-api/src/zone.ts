import { one, query } from "./db.ts";
import type { Query } from "./db.ts";

export const SEOUL = "Asia/Seoul";

/** The zone of a user in SQL, cheap for the many without one. `user` is the alias of a users row. */
export const zoneSql = (user: string): string => `(CASE WHEN ${user}.time_zone IS NULL THEN '${SEOUL}' ELSE time_zone_of(${user}.id) END)`;

const offsetMs = (at: Date, zone: string): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at);
  const of = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(of("year"), of("month") - 1, of("day"), of("hour"), of("minute"), of("second")) - Math.floor(at.getTime() / 1000) * 1000;
};

/** A Date whose UTC fields read as the clock of the zone. */
export const clockIn = (at: Date, zone: string): Date => new Date(at.getTime() + offsetMs(at, zone));
/** Back from such a clock to the moment. On the night the clock changes the offset of the moment itself counts. */
export const momentOf = (clock: Date, zone: string): Date =>
  new Date(clock.getTime() - offsetMs(new Date(clock.getTime() - offsetMs(clock, zone)), zone));

/** The start of the day that is `days` after today in the zone. */
export const dayStart = (now: Date, zone: string, days = 0): Date => {
  const clock = clockIn(now, zone);
  return momentOf(new Date(Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate() + days)), zone);
};

const known = (value: unknown): string => {
  const zone = typeof value === "string" ? value : SEOUL;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return SEOUL;
  }
};

export const zoneOf = async (q: Query, userId: string): Promise<string> =>
  known((await one(q, "SELECT time_zone_of($1::uuid) AS zone", [userId]))?.zone);

/** Every zone somebody is counted in; Korean time always is one. */
export const zonesInUse = async (q: Query): Promise<Array<string>> => {
  const { rows } = await query(q, "SELECT DISTINCT time_zone_of(id) AS zone FROM users WHERE time_zone IS NOT NULL");
  return [...new Set([SEOUL, ...rows.map((row) => known(row.zone))])];
};
