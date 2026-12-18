import { recordAuditEvent } from "../audit.ts";
import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, fieldError, uuid5Url } from "../http.ts";
import type { Ctx } from "../types.ts";

/** F-10 connection targets. P9 event triggers read this registry. */
export const BOT_SERVICES = ["GMAIL", "GOOGLE_CALENDAR", "GOOGLE_DRIVE", "EMAIL"] as const;
type BotService = (typeof BOT_SERVICES)[number];

const SCOPE_GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.events";
const SCOPE_DRIVE = "https://www.googleapis.com/auth/drive.file";

const isService = (value: string): value is BotService =>
  (BOT_SERVICES as ReadonlyArray<string>).includes(value);

const botIdOf = async (ctx: Ctx, raw: string): Promise<string> => {
  const id = raw === "push" ? await uuid5Url(`push:bot:${ctx.user.id}`) : raw;
  const row = await one(ctx.deps.query,
    "SELECT id FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [id, ctx.user.id]);
  if (!row) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  return String(row.id);
};

const enabledOf = (value: unknown): boolean => value === true || value === "t" || value === "true";

export const listBotServices = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const integration = await one(ctx.deps.query,
    "SELECT scopes FROM google_integrations WHERE user_id = $1", [ctx.user.id]);
  const scopes = Array.isArray(integration?.scopes) ? integration.scopes.map(String) : [];
  const alias = await one(ctx.deps.query,
    "SELECT user_id FROM user_email_aliases WHERE user_id = $1", [ctx.user.id]);
  const saved = await query(ctx.deps.query,
    "SELECT service, enabled FROM bot_service_connections WHERE bot_id = $1", [botId]);
  const toggles = new Map(saved.rows.map((row) => [String(row.service), enabledOf(row.enabled)]));
  const feature = {
    GMAIL: ctx.env.GOOGLE_GMAIL_BETA_ENABLED === "true",
    GOOGLE_CALENDAR: ctx.env.GOOGLE_CALENDAR_ENABLED === "true",
    GOOGLE_DRIVE: ctx.env.GOOGLE_DRIVE_ENABLED === "true",
    EMAIL: ctx.env.EMAIL_INBOUND_ENABLED === "true",
  } as const;
  const connected = {
    GMAIL: feature.GMAIL && scopes.includes(SCOPE_GMAIL),
    GOOGLE_CALENDAR: feature.GOOGLE_CALENDAR && scopes.includes(SCOPE_CALENDAR),
    GOOGLE_DRIVE: feature.GOOGLE_DRIVE && scopes.includes(SCOPE_DRIVE),
    EMAIL: feature.EMAIL && Boolean(alias),
  } as const;
  return data(200, {
    services: BOT_SERVICES.map((service) => ({
      service,
      featureEnabled: feature[service],
      connected: connected[service],
      enabled: toggles.get(service) ?? true,
    })),
  }, ctx.rid);
};

export const setBotService = async (ctx: Ctx, rawBotId: string): Promise<Response> => {
  const botId = await botIdOf(ctx, rawBotId);
  const { values } = await strictBody(ctx.request, {
    service: { kind: "str", required: true },
    enabled: { kind: "bool", required: true },
  });
  const service = String(values.service).toUpperCase();
  if (!isService(service)) {
    throw fieldError("service", `must be one of ${BOT_SERVICES.join(", ")}`);
  }
  const enabled = values.enabled === true;
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    `INSERT INTO bot_service_connections (bot_id, service, enabled, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (bot_id, service) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
    [botId, service, enabled, now]);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "bot.service_connection.updated",
    trigger: "user",
    step: "setBotService",
    actor: { kind: "user", userId: ctx.user.id },
    targetId: botId,
    args: { service, enabled },
  });
  return data(200, { service, enabled }, ctx.rid);
};

export const dispatchBotServices = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const match = path.match(/^\/api\/v1\/bots\/([^/]+)\/services$/);
  if (!match) {return null;}
  if (ctx.request.method === "GET") {return listBotServices(ctx, match[1]);}
  if (ctx.request.method === "PUT") {return setBotService(ctx, match[1]);}
  return null;
};