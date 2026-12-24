import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import type { Query } from "../db.ts";
import { HttpError, data, fieldError, uuid5Url } from "../http.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { BOT_SERVICES, isService, serviceConnected, serviceFeature, serviceState } from "./service-registry.ts";

/** F-10: internal SQL events and the four external service targets are all registered. */
export const EVENT_SERVICES = ["INTERNAL", ...BOT_SERVICES] as const;
export type EventService = (typeof EVENT_SERVICES)[number];

export const EVENT_TYPES = {
  INTERNAL: ["DEADLINE", "INTERVIEW", "APPLICATION_CHANGE"],
  GMAIL: ["MESSAGE"],
  GOOGLE_CALENDAR: ["CHANGE"],
  GOOGLE_DRIVE: ["FILE_CHANGE"],
  EMAIL: ["RECEIVED"],
} as const;

export const isEventService = (value: string): value is EventService =>
  (EVENT_SERVICES as ReadonlyArray<string>).includes(value);

export const eventServiceOf = (value: string): EventService => {
  if (!isEventService(value)) {throw new Error(`unknown event service ${value}`);}
  return value;
};

const eventTypeOf = (service: EventService, value: string): string | null =>
  (EVENT_TYPES[service] as ReadonlyArray<string>).includes(value) ? value : null;

const botIdOf = async (ctx: Ctx, raw: string): Promise<string> => {
  const id = raw === "push" ? await uuid5Url(`push:bot:${ctx.user.id}`) : raw;
  const row = await one(ctx.deps.query,
    "SELECT id FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return String(row.id);
};

/** Register every target once. Flags and connections decide whether it runs, not whether it exists. */
export const ensureEventTriggers = async (q: Query, botId: string): Promise<void> => {
  const values: Array<string> = [];
  const params: Array<unknown> = [botId];
  for (const service of EVENT_SERVICES) {
    for (const eventType of EVENT_TYPES[service]) {
      params.push(service, eventType);
      values.push(`($1, $${params.length - 1}, $${params.length})`);
    }
  }
  await query(q,
    `INSERT INTO bot_event_triggers (bot_id, service, event_type)
     VALUES ${values.join(", ")} ON CONFLICT (bot_id, service, event_type) DO NOTHING`,
    params);
};

export const listEventTriggers = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  await ensureEventTriggers(ctx.deps.query, botId);
  const [rows, state] = await Promise.all([
    query(ctx.deps.query,
      `SELECT t.service, t.event_type, t.enabled, t.last_checked_at, b.kind AS bot_kind
     FROM bot_event_triggers t JOIN bots b ON b.id = t.bot_id
     WHERE t.bot_id = $1 ORDER BY t.service, t.event_type`,
      [botId]),
    serviceState(ctx, ctx.user.id),
  ]);
  const triggers = rows.rows.map((row) => {
    const service = eventServiceOf(String(row.service));
    const featureEnabled = service === "INTERNAL" ? true : serviceFeature(ctx.env, service, termsApply(ctx));
    const connected = service === "INTERNAL" ? true : serviceConnected(ctx.env, service, state, termsApply(ctx));
    const enabled = row.enabled === true || row.enabled === "t";
    const internal = service === "INTERNAL";
    const pushOnly = !internal || String(row.bot_kind) === "push";
    return {
      service,
      eventType: String(row.event_type),
      enabled,
      featureEnabled,
      connected,
      active: enabled && featureEnabled && connected && pushOnly,
      lastCheckedAt: row.last_checked_at ?? null,
    };
  });
  return data(200, { triggers }, ctx.rid);
};

export const setEventTrigger = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const { values } = await strictBody(ctx.request, {
    service: { kind: "str", required: true },
    eventType: { kind: "str", required: true },
    enabled: { kind: "bool", required: true },
  });
  const service = String(values.service).toUpperCase();
  if (!isEventService(service)) {
    throw fieldError("service", `must be one of ${EVENT_SERVICES.join(", ")}`);
  }
  const eventType = eventTypeOf(service, String(values.eventType).toUpperCase());
  if (!eventType) {throw fieldError("eventType", "unknown event for this service");}
  const enabled = values.enabled === true;
  await ensureEventTriggers(ctx.deps.query, botId);
  await query(ctx.deps.query,
    `UPDATE bot_event_triggers SET enabled = $4, updated_at = $5
     WHERE bot_id = $1 AND service = $2 AND event_type = $3`,
    [botId, service, eventType, enabled, ctx.now.toISOString()]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "bot.event_trigger.updated",
    trigger: "user",
    step: "setEventTrigger",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: botId,
    args: { service, eventType, enabled },
  });
  return data(200, { service, eventType, enabled }, ctx.rid);
};

export const dispatchEventTriggers = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const match = path.match(/^\/api\/v1\/bots\/([^/]+)\/event-triggers$/);
  if (!match) {return null;}
  if (ctx.request.method === "GET") {return listEventTriggers(ctx, match[1]);}
  if (ctx.request.method === "PUT") {return setEventTrigger(ctx, match[1]);}
  return null;
};

export { isService };