import { one } from "../db.ts";
import { codePoints, data, fieldError, requireUuid } from "../http.ts";
import type { Ctx } from "../types.ts";
import { notFound, readObject } from "./recruiting-shared.ts";

const REASONS = ["harmful", "wrong", "other"];
const NOTE_MAX = 500;

const reportMessage = async (ctx: Ctx): Promise<Response> => {
  const body = await readObject(ctx.request);
  const messageId = requireUuid(String(body.messageId ?? ""), "messageId");
  const botId = requireUuid(String(body.botId ?? ""), "botId");
  if (typeof body.reason !== "string" || !REASONS.includes(body.reason)) {
    throw fieldError("reason", `must be one of ${REASONS.join(", ")}`);
  }
  let note: string | null = null;
  if (body.note !== undefined) {
    if (typeof body.note !== "string") {throw fieldError("note", "must be a string");}
    if (codePoints(body.note) > NOTE_MAX) {throw fieldError("note", `must be at most ${NOTE_MAX} characters`);}
    note = body.note;
  }
  const message = await one(ctx.deps.query,
    `SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.id = $1 AND c.user_id = $2 AND c.bot_id = $3`,
    [messageId, ctx.user.id, botId]);
  if (!message) {throw notFound();}
  const inserted = await one(ctx.deps.query,
    `INSERT INTO message_reports (user_id, bot_id, message_id, reason, note)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, message_id) DO NOTHING
     RETURNING id`,
    [ctx.user.id, botId, messageId, body.reason, note]);
  if (inserted) {
    console.info(JSON.stringify({ event: "message_report_created", reportId: String(inserted.id), reason: body.reason }));
    return data(201, { id: String(inserted.id) }, ctx.rid);
  }
  const existing = await one(ctx.deps.query,
    "SELECT id FROM message_reports WHERE user_id = $1 AND message_id = $2",
    [ctx.user.id, messageId]);
  if (!existing) {throw notFound();}
  return data(200, { id: String(existing.id) }, ctx.rid);
};

export const dispatchMessageReports = async (ctx: Ctx, path: string): Promise<Response | null> => {
  if (path === "/api/v1/me/message-reports" && ctx.request.method === "POST") {return reportMessage(ctx);}
  return null;
};