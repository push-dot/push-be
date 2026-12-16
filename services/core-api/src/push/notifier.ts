import { isMissingRelation, query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";

const EXPO_PUSH = "https://exp.host/--/api/v2/push/send";

// push-bot is an Exact iOS app: no app code runs when a push arrives, and a tap opens only `data.navigate`.
// It names the target as a path (/notification/<kind>/<id>) so push-bot's own routing table picks the screen.
export const navigateOf = (target: JsonObject): string | null => {
  const { kind, id } = target;
  if (typeof kind !== "string" || !kind) {return null;}
  return `/notification/${encodeURIComponent(kind)}/${encodeURIComponent(typeof id === "string" ? id : "")}`;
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
  const token = ctx.env.EXPO_ACCESS_TOKEN?.trim() ?? "";
  if (!token) {return;}
  let rows;
  try {
    // No push during the 30-day deletion grace period. push-bot devices only get Bot notifications; Push devices get everything.
    rows = await query(ctx.deps.query, "SELECT d.token, d.app FROM user_devices d JOIN users u ON u.id = d.user_id WHERE d.user_id = $1 AND u.deletion_requested_at IS NULL AND ($2 = 'bot' OR d.app = 'push') AND ($3::text IS NULL OR d.app = $3)", [userId, source, app]);
  } catch (error) {
    if (isMissingRelation(error)) {return;}
    throw error;
  }
  if (!rows.rows.length) {return;}
  const messages = rows.rows.map((row) => ({ to: String(row.token), title, body, data: dataFor(row.app, data) }));
  const fetchImpl = ctx.deps.fetch ?? fetch;
  try {
    await fetchImpl(EXPO_PUSH, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(messages),
    });
  } catch {
    return;
  }
};
