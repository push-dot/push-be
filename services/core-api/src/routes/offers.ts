import { hasBlocked, isBlockedBetween, noBlockBetween } from "../blocks.ts";
import { isUndefinedColumn, one, query } from "../db.ts";
import type { QueryResult } from "../db.ts";
import { HttpError, asBool, data, fieldError, noContent, pageBody, requireUuid } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { notFound, readObject, textOf, countWhere, person, offerDto, OFFER_COLS, OFFER_FROM, notify, senderActs, withNotice, companyStays, offerStays } from "./recruiting-shared.ts";

type Row = QueryResult["rows"][number];
type Body = Awaited<ReturnType<typeof readObject>>;

// Across a block an offer is gone for both, as a deleted one. The row stays, so an unblock brings it back.
const BOTH_SIDES = noBlockBetween("o.sender_id", "o.profile_user_id");
const SHOWN = `${BOTH_SIDES} AND ${offerStays("o")}`;

const OFFER_SELECT = "SELECT oa.archived_at, " + OFFER_COLS + OFFER_FROM;

const withArchive = (user: string): string => " LEFT JOIN offer_archives oa ON oa.offer_id = o.id AND oa.user_id = " + user;

async function listOffers(ctx: Ctx): Promise<Response> {
  const box = ctx.url.searchParams.get("box");
  if (box !== "received" && box !== "sent") {throw fieldError("box", "must be received or sent");}
  const archived = ctx.url.searchParams.get("archived");
  if (archived !== null && archived !== "0" && archived !== "1") {throw fieldError("archived", "must be 0 or 1");}
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [ctx.user.id];
  const mine = box === "received" ? "o.profile_user_id" : "o.sender_id";
  let sql = OFFER_SELECT + withArchive("$1") + ` WHERE ${mine} = $1 AND oa.offer_id IS ${archived === "1" ? "NOT NULL" : "NULL"} AND ${SHOWN}`;
  if (box === "sent") {sql += ` AND ${senderActs("o")}`;}
  const total = await countWhere(ctx, sql, " FROM offers o", params.slice());
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (o.created_at, o.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY o.created_at DESC, o.id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({ item: offerDto(row), createdAt: row.created_at, id: String(row.id) }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid, total);
}

const OWN_OFFER = ` WHERE o.id = $1 AND ((o.sender_id = $2 AND ${senderActs("o")}) OR o.profile_user_id = $2)`;

async function offerFor(ctx: Ctx, idRaw: string, visible = ` AND ${SHOWN}`): Promise<Row> {
  const id = requireUuid(idRaw, "id");
  const row = await one(ctx.deps.query, OFFER_SELECT + withArchive("$2") + OWN_OFFER + visible, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
}

async function getOffer(ctx: Ctx, idRaw: string): Promise<Response> {
  const row = await offerFor(ctx, idRaw);
  if (String(row.profile_user_id) === ctx.user.id && String(row.status) === "SENT") {
    const now = ctx.now.toISOString();
    await query(ctx.deps.query, "UPDATE offers SET status = 'READ', read_at = $2 WHERE id = $1 AND status = 'SENT'", [row.id, now]);
    row.status = "READ";
    row.read_at = now;
  }
  return data(200, offerDto(row), ctx.rid);
}

async function decideOffer(ctx: Ctx, idRaw: string, status: "ACCEPTED" | "DECLINED"): Promise<Response> {
  const row = await offerFor(ctx, idRaw);
  if (String(row.profile_user_id) !== ctx.user.id) {throw new HttpError(403, "FORBIDDEN", "only the recipient can respond");}
  const current = String(row.status);
  if (current !== "SENT" && current !== "READ") {throw new HttpError(409, "CONFLICT", "offer is already closed");}
  const body: Body = await readObject(ctx.request).catch((error: unknown) => {
    if (error instanceof HttpError && error.message === "request body required") {return {};}
    throw error;
  });
  let reply = "";
  if (status === "ACCEPTED" && (body.reply !== null && body.reply !== undefined)) {reply = textOf(body.reply, "reply", 1, 2000);}
  const now = ctx.now.toISOString();
  const guard = ` WHERE id = $1 AND status IN ('SENT', 'READ') AND ${companyStays("offers.company_id")} RETURNING id`;
  const decide = (update: string, params: Array<unknown>): Promise<void> => withNotice(ctx, async (q) => {
    if (!await one(q, update + guard, params)) {
      // 404 when the company's mark landed after the read above.
      await offerFor(ctx, String(row.id));
      throw new HttpError(409, "CONFLICT", "offer is already closed");
    }
    if (reply) {
      await query(q,
        "INSERT INTO offer_messages (id, offer_id, sender_id, body, created_at) VALUES ($1,$2,$3,$4,$5)",
        [crypto.randomUUID(), row.id, ctx.user.id, reply, now]);
    }
  }, async (scoped) => {
    if (status === "ACCEPTED" && asBool(row.sender_acts)) {
      await notify(scoped, String(row.sender_id), "OFFER", { ko: "제안을 수락했어요", en: "Your offer was accepted" }, "", { kind: "offer", id: String(row.id) });
    }
  });
  try {
    await decide("UPDATE offers SET status = $2, responded_at = $3", [row.id, status, now]);
  } catch (error) {
    // A new transaction: the failed one takes no statement.
    if (!isUndefinedColumn(error)) {throw error;}
    await decide("UPDATE offers SET status = $2", [row.id, status]);
  }
  row.status = status;
  row.responded_at = now;
  return data(200, offerDto(row), ctx.rid);
}

async function archiveOffer(ctx: Ctx, idRaw: string, archive: boolean): Promise<Response> {
  const offer = await offerFor(ctx, idRaw);
  if (archive) {
    await query(ctx.deps.query,
      "INSERT INTO offer_archives (user_id, offer_id, archived_at) VALUES ($1,$2,$3) ON CONFLICT (user_id, offer_id) DO NOTHING",
      [ctx.user.id, offer.id, ctx.now.toISOString()]);
  } else {
    await query(ctx.deps.query, "DELETE FROM offer_archives WHERE user_id = $1 AND offer_id = $2", [ctx.user.id, offer.id]);
  }
  return data(200, offerDto(await offerFor(ctx, idRaw)), ctx.rid);
}

async function reportOffer(ctx: Ctx, idRaw: string): Promise<Response> {
  // The one who blocked may still report; for the one who was only blocked the offer is gone.
  const offer = await offerFor(ctx, idRaw, "");
  const reported = String(offer.sender_id) === ctx.user.id ? String(offer.profile_user_id) : String(offer.sender_id);
  if (await isBlockedBetween(ctx.deps.query, ctx.user.id, reported) && !await hasBlocked(ctx.deps.query, ctx.user.id, reported)) {throw notFound();}
  const body: Body = await readObject(ctx.request).catch((error: unknown) => {
    if (error instanceof HttpError && error.message === "request body required") {return {};}
    throw error;
  });
  const reason = (body.reason === null || body.reason === undefined) ? null : textOf(body.reason, "reason", 1, 500);
  await query(ctx.deps.query,
    "INSERT INTO offer_reports (id, reporter_id, reported_user_id, offer_id, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
    [ctx.rowId ?? crypto.randomUUID(), ctx.user.id, reported, offer.id, reason, ctx.now.toISOString()]);
  return noContent(ctx.rid);
}

async function listOfferMessages(ctx: Ctx, idRaw: string): Promise<Response> {
  const offer = await offerFor(ctx, idRaw);
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [offer.id];
  let sql = `SELECT m.id, m.offer_id, m.sender_id, u.display_name AS sender_name, m.body, m.created_at
    FROM offer_messages m JOIN users u ON u.id = m.sender_id WHERE m.offer_id = $1`;
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (m.created_at, m.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY m.created_at DESC, m.id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({
    item: {
      id: String(row.id),
      offerId: String(row.offer_id),
      sender: person(row, "sender_id", "sender_name"),
      body: String(row.body ?? ""),
      createdAt: ts(row.created_at),
    },
    createdAt: row.created_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}

async function postOfferMessage(ctx: Ctx, idRaw: string): Promise<Response> {
  const offer = await offerFor(ctx, idRaw);
  if (String(offer.status) !== "ACCEPTED" || !asBool(offer.sender_acts)) {throw new HttpError(409, "CONFLICT", "offer is not accepted");}
  const other = String(offer.sender_id) === ctx.user.id ? String(offer.profile_user_id) : String(offer.sender_id);
  const body = await readObject(ctx.request);
  const text = textOf(body.body, "body", 1, 2000);
  const id = ctx.rowId ?? crypto.randomUUID();
  const now = ctx.now.toISOString();
  await withNotice(ctx, async (q) => {
    await query(q,
      "INSERT INTO offer_messages (id, offer_id, sender_id, body, created_at) VALUES ($1,$2,$3,$4,$5)",
      [id, offer.id, ctx.user.id, text, now]);
  }, (scoped) => notify(scoped, other, "OFFER", { ko: "새 메시지", en: "New message" }, text, { kind: "offer", id: String(offer.id) }));
  return data(201, {
    id, offerId: String(offer.id), sender: { id: ctx.user.id, displayName: ctx.user.displayName }, body: text, createdAt: ts(now),
  }, ctx.rid);
}

export const dispatchOffers = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/me/offers" && method === "GET") {return listOffers(ctx);}
  const messages = path.match(/^\/api\/v1\/me\/offers\/([^/]+)\/messages$/);
  if (messages && method === "GET") {return listOfferMessages(ctx, messages[1]);}
  if (messages && method === "POST") {return postOfferMessage(ctx, messages[1]);}
  const accept = path.match(/^\/api\/v1\/me\/offers\/([^/]+)\/accept$/);
  if (accept && method === "POST") {return decideOffer(ctx, accept[1], "ACCEPTED");}
  const decline = path.match(/^\/api\/v1\/me\/offers\/([^/]+)\/decline$/);
  if (decline && method === "POST") {return decideOffer(ctx, decline[1], "DECLINED");}
  const archive = path.match(/^\/api\/v1\/me\/offers\/([^/]+)\/(archive|unarchive)$/);
  if (archive && method === "POST") {return archiveOffer(ctx, archive[1], archive[2] === "archive");}
  const report = path.match(/^\/api\/v1\/me\/offers\/([^/]+)\/report$/);
  if (report && method === "POST") {return reportOffer(ctx, report[1]);}
  const offerId = path.match(/^\/api\/v1\/me\/offers\/([^/]+)$/);
  if (offerId && method === "GET") {return getOffer(ctx, offerId[1]);}
  return null;
};
