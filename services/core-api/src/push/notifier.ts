import { isMissingRelation, query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";

const EXPO_PUSH = "https://exp.host/--/api/v2/push/send";
const APPS = ["push", "push-bot"];

// push-bot is an Exact iOS app: no app code runs when a push arrives, and a tap opens only `data.navigate`.
// The path is the app screen itself, so Exact quiet_push_when_shown can hide a push for the screen in use.
// Keep in step with services/ai/src/app/workers/handlers/notify.py: same table, same tests.
export const navigateOf = (target: JsonObject): string | null => {
  const { kind, id } = target;
  if (typeof kind !== "string" || !kind) {return null;}
  if (typeof id === "string" && id) {
    if (kind === "code_session") {return `/code/${encodeURIComponent(id)}`;}
    if (kind === "bot") {return `/bots/${encodeURIComponent(id)}`;}
  }
  return `/notification/${encodeURIComponent(kind)}/${encodeURIComponent(typeof id === "string" ? id : "")}`;
};

// Bot and Code pushes go only to push-bot devices (owner decision); a conversation push goes
// only to Push app devices; other targets follow the source rule.
export const appForTarget = (target: JsonObject): "push" | "push-bot" | null => {
  if (target.kind === "bot" || target.kind === "code_session") {return "push-bot";}
  if (target.kind === "conversation") {return "push";}
  return null;
};

const dataFor = (app: unknown, data: JsonObject): JsonObject => {
  const navigate = app === "push-bot" ? navigateOf(data) : null;
  return navigate ? { ...data, navigate } : data;
};

export const deliverPush = async (
  ctx: Ctx,
  userId: string,
  title: string,
  body: string,
  data: JsonObject,
  source: "bot" | "push",
  // Only this app's devices (a feature one app has, like Code in push-bot). Null: every device the source allows.
  app: string | null = null,
): Promise<void> => {
  let rows;
  try {
    // No push during the 30-day deletion grace period. Bot and Code pushes go only to push-bot devices (owner decision).
    rows = await query(ctx.deps.query, "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id WHERE d.user_id = $1 AND u.deletion_requested_at IS NULL AND ($2 = 'bot' OR d.app = 'push') AND ($3::text IS NULL OR d.app = $3)", [userId, source, app]);
  } catch (error) {
    if (isMissingRelation(error)) {return;}
    throw error;
  }
  if (!rows.rows.length) {return;}
  const batches = APPS.flatMap((name) => {
    const own = rows.rows.filter((row) => row.app === name);
    return own.length > 0 ? [own.map((row) => ({ to: String(row.token), title, body, data: dataFor(row.app, data) }))] : [];
  });
  const unknown = rows.rows.length - batches.flat().length;
  if (unknown > 0) {console.warn(`expo push: ${unknown} devices skipped, their app is unknown`);}
  await Promise.all(batches.map((messages) => send(ctx, messages)));
};

/** One app per request: the apps are two Expo projects, and Expo refuses a whole request that mixes them. */
const send = async (ctx: Ctx, messages: Array<JsonObject>): Promise<void> => {
  // Expo needs the access token only when the account turns on enhanced push security.
  const token = ctx.env.EXPO_ACCESS_TOKEN?.trim() ?? "";
  try {
    const res = await (ctx.deps.fetch ?? fetch)(EXPO_PUSH, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : undefined),
        "content-type": "application/json",
        accept: "application/json",
        "x-trace-id": ctx.traceId ?? ctx.rid,
      },
      body: JSON.stringify(messages),
    });
    if (!res.ok) {console.warn(`expo push: ${messages.length} refused with status ${res.status}`);}
  } catch (error) {
    console.warn(`expo push: ${messages.length} not sent: ${error instanceof Error ? error.name : "unknown error"}`);
  }
};
