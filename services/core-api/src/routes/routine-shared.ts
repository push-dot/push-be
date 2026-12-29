import { recordAuditEvent } from "../audit.ts";
import { one } from "../db.ts";
import { HttpError, uuid5Url } from "../http.ts";
import type { Ctx } from "../types.ts";
import { clockIn, momentOf, SEOUL } from "../zone.ts";

const ROUTINE_INTERVALS = [240, 720, 1440] as const;
export const ROUTINE_KINDS = ["look_around", "check"] as const;
export type RoutineKind = (typeof ROUTINE_KINDS)[number];
export type Interval = (typeof ROUTINE_INTERVALS)[number];

export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
const CRON_MINUTE = 15;

export const CHECK_LIMIT = { FREE: 2, BASIC: 2, PRO: 6, ULTRA: 24 } as const;

export const isPlan = (value: string): value is keyof typeof CHECK_LIMIT => value in CHECK_LIMIT;

export const isRoutineKind = (value: string): value is RoutineKind =>
  (ROUTINE_KINDS as ReadonlyArray<string>).includes(value);

export const routineKindOf = (value: string): RoutineKind => {
  if (!isRoutineKind(value)) {throw new Error(`unknown routine kind ${value}`);}
  return value;
};

export const isInterval = (value: number): value is Interval =>
  (ROUTINE_INTERVALS as ReadonlyArray<number>).includes(value);
export const kstDay = (now: Date): string => new Date(now.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);

type Slot = { slotKey: string; scheduledFor: Date };

/** Slots are anchored to the hourly cron's minute, so a :15 run is never late. */
export const routineSlot = (kind: RoutineKind, intervalMinutes: number, now: Date, zone = SEOUL): Slot | null => {
  const clock = clockIn(now, zone);
  const minutes = clock.getUTCHours() * 60 + clock.getUTCMinutes();
  const slotMinute = (CRON_MINUTE + clock.getUTCMinutes() - now.getUTCMinutes() + 60) % 60;
  let slots: Array<number>;
  if (kind === "look_around") {
    // O-141: only 08:00 and 13:00 KST. The cron fires at :15.
    slots = [8 * 60 + slotMinute, 13 * 60 + slotMinute];
  } else {
    const interval = isInterval(intervalMinutes) ? intervalMinutes : 1440;
    slots = [];
    for (let at = slotMinute; at < 24 * 60; at += interval) {slots.push(at);}
  }
  const due = slots.filter((at) => at <= minutes).pop();
  // A caller may run at the top of the hour (08:00) before the cron's :15 slot.
  // Treat a slot up to CRON_MINUTE away as the current one; the unique slot key
  // still makes the top-of-hour run and the cron run one wakeup.
  const upcoming = slots.find((at) => at > minutes);
  const picked = upcoming !== undefined && upcoming - minutes <= CRON_MINUTE ? upcoming : due;
  if (picked === undefined) {return null;}
  const day = clock.toISOString().slice(0, 10);
  const hour = Math.floor(picked / 60);
  const minute = picked % 60;
  const scheduledFor = momentOf(new Date(Date.UTC(
    clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate(), hour, minute,
  )), zone);
  const slotKey = `${day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return { slotKey, scheduledFor };
};

export const botIdOf = async (ctx: Ctx, raw: string): Promise<string> => {
  const id = raw === "push" ? await uuid5Url(`push:bot:${ctx.user.id}`) : raw;
  const row = await one(ctx.deps.query,
    "SELECT id FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return String(row.id);
};

export const auditDelete = async (ctx: Ctx, eventCode: string, step: string, targetId: string): Promise<void> => {
  await recordAuditEvent(ctx.deps.query, { eventCode, trigger: "user", step, actor: { kind: "user", userId: ctx.user.id }, targetId });
};
