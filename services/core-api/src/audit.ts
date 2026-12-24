import { one } from "./db.ts";
import type { Query } from "./db.ts";

export type AuditActorKind = "user" | "bot_turn" | "check";

export type AuditActor = {
  kind: AuditActorKind;
  userId?: string | null;
  actAsUserId?: string | null;
};

export type AuditEventInput = {
  eventCode: string;
  trigger: string;
  step: string;
  actor: AuditActor;
  targetId?: string | null;
  args?: object | ReadonlyArray<unknown> | null;
  refusalReason?: string | null;
  createdAt?: Date;
};

const ARG_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

const isArgKey = (value: unknown): value is string => typeof value === "string" && ARG_KEY.test(value);

/** Names only: values never reach the audit row. */
export const auditArgKeys = <T extends object>(
  args: T | ReadonlyArray<unknown> | null | undefined,
): Array<string> => {
  const keys: Array<unknown> = [];
  if (Array.isArray(args)) {
    for (const key of args) {keys.push(key);}
  } else if (args && typeof args === "object") {
    keys.push(...Object.keys(args));
  }
  return [...new Set(keys.filter(isArgKey))].sort();
};

/** record_bot_audit_event (0123) accepts only snake_case steps; routes name steps after their camelCase functions. */
export const auditStep = (step: string): string => step.replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** The server route decides trigger/step; never read them from client headers. */
export const recordAuditEvent = async (q: Query, input: AuditEventInput): Promise<string> => {
  const id = crypto.randomUUID();
  await one(q, "SELECT record_bot_audit_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS id", [
    id,
    input.eventCode,
    input.trigger,
    auditStep(input.step),
    input.actor.kind,
    input.actor.userId ?? null,
    input.actor.actAsUserId ?? null,
    input.targetId ?? null,
    auditArgKeys(input.args),
    input.refusalReason ?? null,
    (input.createdAt ?? new Date()).toISOString(),
  ]);
  return id;
};

/** A direct user call is `user`; an internal act-as call is a bot turn unless the route says `check`. */
export const auditActorFromRequest = (
  request: Request,
  userId: string,
  kind?: AuditActorKind,
): AuditActor => {
  const actAs = request.headers.get("x-push-act-as");
  if (kind) {return { kind, userId, actAsUserId: actAs };}
  return actAs ? { kind: "bot_turn", userId, actAsUserId: actAs } : { kind: "user", userId };
};

export const purgeExpiredAuditPartitions = async (
  q: Query,
  retentionMonths = 24,
): Promise<number> => {
  const row = await one(q, "SELECT drop_expired_bot_audit_partitions($1) AS dropped", [retentionMonths]);
  return Number(row?.dropped ?? 0);
};

// D13: raw access records are kept 1 year (browser_actions) and 2 years (admin_access_log).
export const purgeOldBrowserActions = async (q: Query): Promise<number> => {
  const result = await q("DELETE FROM browser_actions WHERE id IN (SELECT id FROM browser_actions WHERE created_at < now() - interval '1 year' LIMIT 5000)");
  return result.rowCount ?? 0;
};

export const purgeOldAdminAccessLog = async (q: Query): Promise<number> => {
  const result = await q("DELETE FROM admin_access_log WHERE id IN (SELECT id FROM admin_access_log WHERE created_at < now() - interval '2 years' LIMIT 5000)");
  return result.rowCount ?? 0;
};
