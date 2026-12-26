import { one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, requireUuid, uuid5Url } from "../http.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";

// Finding the caller's Bot, and the BotRef of the contract.

export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

const PUSH_LABEL = "Push Bot";

const PUSH_ADDRESS = "push";

const pushBotId = (userId: string): Promise<string> => uuid5Url(`push:bot:${userId}`);

export type BotRow = Row;

/** Columns bot_id, kind, display_name and color of any row to the BotRef of the contract. */
export const botRef = (row: BotRow): JsonObject => ({
  id: String(row.bot_id),
  kind: String(row.kind),
  displayName: String(row.display_name ?? ""),
  color: String(row.kind) === "push" ? null : String(row.color),
});

const BOT_COLS = "b.id, b.kind, b.company_id, b.company_name, b.color, b.posting_id, b.posting_url, b.display_name, b.avatar_key, b.mascot_key, b.notifications_muted, b.revision, b.created_at, b.updated_at";

// No conflict target: two first requests at once collide on the one-Push-Bot-per-user index as well as on the id.
export const ensurePushBot = async (ctx: Ctx): Promise<string> => {
  const id = await pushBotId(ctx.user.id);
  const now = ctx.now.toISOString();
  await query(ctx.deps.query,
    `INSERT INTO bots (id, user_id, kind, company_name, display_name, created_at, updated_at)
     VALUES ($1,$2,'push','', $3,$4,$4)
     ON CONFLICT DO NOTHING`,
    [id, ctx.user.id, PUSH_LABEL, now]);
  return id;
};

/**
 * `{id}` of a /bots/{id} route to a live bot the caller owns, or 404. `push` is the caller's Push Bot,
 * which is inserted when a read finds it missing, so every route works before the first GET /bots.
 */
export const resolveBot = async (ctx: Ctx, raw: string): Promise<BotRow> => {
  const pushId = await pushBotId(ctx.user.id);
  const id = raw === PUSH_ADDRESS ? pushId : requireUuid(raw, "id");
  const select = () => one(ctx.deps.query,
    `SELECT ${BOT_COLS} FROM bots b WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL`,
    [id, ctx.user.id]);
  let row = await select();
  if (!row && id === pushId) {
    await ensurePushBot(ctx);
    row = await select();
  }
  if (!row) {throw notFound();}
  return row;
};
