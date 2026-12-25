import { one } from "../db.ts";
import type { Ctx } from "../types.ts";

/** F-10 connection targets. P9 event triggers read this registry. */
export const BOT_SERVICES = ["GMAIL", "GOOGLE_CALENDAR", "GOOGLE_DRIVE", "EMAIL"] as const;
export type BotService = (typeof BOT_SERVICES)[number];

const SCOPE_GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const SCOPE_CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";

export const isService = (value: string): value is BotService =>
  (BOT_SERVICES as ReadonlyArray<string>).includes(value);

/** `applies`: terms 1.4 apply to the user asked about (switches.ts); Calendar and Drive are off without it. */
export const serviceFeature = (env: Ctx["env"], service: BotService, applies: boolean): boolean => ({
  // Turn on only after the agreement text and the privacy policy name Gmail again.
  GMAIL: env.GOOGLE_GMAIL_BETA_ENABLED === "true",
  GOOGLE_CALENDAR: applies && env.GOOGLE_CALENDAR_ENABLED === "true",
  GOOGLE_DRIVE: applies && env.GOOGLE_DRIVE_ENABLED === "true",
  EMAIL: env.EMAIL_INBOUND_ENABLED === "true",
})[service];

export type ServiceState = { scopes: Array<string>; hasAlias: boolean; driveConnected: boolean };

export const serviceState = async (ctx: Ctx, userId: string): Promise<ServiceState> => {
  const integration = await one(ctx.deps.query,
    "SELECT scopes FROM google_integrations WHERE user_id = $1", [userId]);
  const scopes = Array.isArray(integration?.scopes) ? integration.scopes.map(String) : [];
  const drive = await one(ctx.deps.query,
    "SELECT needs_reauth FROM google_drive_connections WHERE user_id = $1", [userId]);
  const alias = await one(ctx.deps.query,
    "SELECT user_id FROM user_email_aliases WHERE user_id = $1", [userId]);
  const driveConnected = drive !== null && drive.needs_reauth !== true && drive.needs_reauth !== "t";
  return { scopes, hasAlias: Boolean(alias), driveConnected };
};

export const serviceConnected = (
  env: Ctx["env"],
  service: BotService,
  state: ServiceState,
  applies: boolean,
): boolean => ({
  GMAIL: serviceFeature(env, "GMAIL", applies) && state.scopes.includes(SCOPE_GMAIL),
  GOOGLE_CALENDAR: serviceFeature(env, "GOOGLE_CALENDAR", applies) && state.scopes.includes(SCOPE_CALENDAR),
  GOOGLE_DRIVE: serviceFeature(env, "GOOGLE_DRIVE", applies) && state.driveConnected,
  EMAIL: serviceFeature(env, "EMAIL", applies) && state.hasAlias,
})[service];