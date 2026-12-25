import { outside } from "../outside.ts";
import { isMissingRelation, query } from "../db.ts";
import { isJsonObject } from "../json.ts";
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
    return own.length > 0 ? [{ app: name, messages: own.map((row) => ({ to: String(row.token), title, body, data: dataFor(row.app, data) })) }] : [];
  });
  const unknown = rows.rows.length - batches.reduce((sum, batch) => sum + batch.messages.length, 0);
  if (unknown > 0) {console.warn(`expo push: ${unknown} devices skipped, their app is unknown`);}
  await Promise.all(batches.map((batch) => send(ctx, batch.app, batch.messages)));
};

const logRefused = (app: string, code: string): void => {
  console.warn(JSON.stringify({ event: "push.refused", level: "warning", code, app }));
};

/** One app per request: the apps are two Expo projects, and Expo refuses a whole request that mixes them. */
const send = async (ctx: Ctx, app: string, messages: Array<JsonObject>): Promise<void> => {
  // Expo needs the access token only when the account turns on enhanced push security.
  const token = ctx.env.EXPO_ACCESS_TOKEN?.trim() ?? "";
  try {
    const res = await outside(ctx.deps.fetch ?? fetch, "expo")(EXPO_PUSH, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : undefined),
        "content-type": "application/json",
        accept: "application/json",
        "x-trace-id": ctx.traceId ?? ctx.rid,
      },
      body: JSON.stringify(messages),
    });
    if (!res.ok) {
      for (const _ of messages) {logRefused(app, `http_${res.status}`);}
      return;
    }
    const answer: unknown = await res.json().catch(() => null);
    if (!isJsonObject(answer)) {
      logRefused(app, "unreadable_answer");
      return;
    }
    for (const ticket of Array.isArray(answer.data) ? answer.data : []) {
      if (!isJsonObject(ticket) || ticket.status !== "error") {continue;}
      const code = isJsonObject(ticket.details) ? ticket.details.error : null;
      logRefused(app, typeof code === "string" && /^[A-Za-z]{1,40}$/.test(code) ? code : "unknown");
    }
  } catch (error) {
    console.warn(`expo push: ${messages.length} not sent: ${error instanceof Error ? error.name : "unknown error"}`);
  }
};
