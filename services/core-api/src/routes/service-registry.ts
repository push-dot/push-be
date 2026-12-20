import { one } from "../db.ts";
import type { Ctx } from "../types.ts";

/** F-10 connection targets. P9 event triggers read this registry. */
export const BOT_SERVICES = ["GMAIL", "GOOGLE_CALENDAR", "GOOGLE_DRIVE", "EMAIL"] as const;
export type BotService = (typeof BOT_SERVICES)[number];

const SCOPE_GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.events";
const SCOPE_DRIVE = "https://www.googleapis.com/auth/drive.file";

export const isService = (value: string): value is BotService =>
  (BOT_SERVICES as ReadonlyArray<string>).includes(value);

export const serviceFeature = (env: Ctx["env"], service: BotService): boolean => ({
  GMAIL: env.GOOGLE_GMAIL_BETA_ENABLED === "true",
  GOOGLE_CALENDAR: env.GOOGLE_CALENDAR_ENABLED === "true",
  GOOGLE_DRIVE: env.GOOGLE_DRIVE_ENABLED === "true",
  EMAIL: env.EMAIL_INBOUND_ENABLED === "true",
})[service];

export type ServiceState = { scopes: Array<string>; hasAlias: boolean };

export const serviceState = async (ctx: Ctx, userId: string): Promise<ServiceState> => {
  const integration = await one(ctx.deps.query,
    "SELECT scopes FROM google_integrations WHERE user_id = $1", [userId]);
  const scopes = Array.isArray(integration?.scopes) ? integration.scopes.map(String) : [];
  const alias = await one(ctx.deps.query,
    "SELECT user_id FROM user_email_aliases WHERE user_id = $1", [userId]);
  return { scopes, hasAlias: Boolean(alias) };
};

export const serviceConnected = (
  env: Ctx["env"],
  service: BotService,
  state: ServiceState,
): boolean => ({
  GMAIL: serviceFeature(env, "GMAIL") && state.scopes.includes(SCOPE_GMAIL),
  GOOGLE_CALENDAR: serviceFeature(env, "GOOGLE_CALENDAR") && state.scopes.includes(SCOPE_CALENDAR),
  GOOGLE_DRIVE: serviceFeature(env, "GOOGLE_DRIVE") && state.scopes.includes(SCOPE_DRIVE),
  EMAIL: serviceFeature(env, "EMAIL") && state.hasAlias,
})[service];