import { INVITES_PER_MEMBER, OPEN_SEATS, directSource, inviteUrl, newInviteCode, parseInviteCode } from "../bot-access.ts";
import { isUnique, one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, data, fieldError } from "../http.ts";
import { ts } from "../page.ts";
import { allow } from "../ratelimit.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

const ACCESS_PATH = "/api/v1/me/bot-access";
const INVITES_PATH = "/api/v1/me/bot-access/invites";
const REDEEM_PATH = "/api/v1/me/bot-access/redeem";
const REDEEM_PER_HOUR = 5;
const HOUR_MINUTES = 60;

const STATE = "SELECT u.phone, a.status, a.source, a.invites_left, a.created_at, a.admitted_at FROM users u LEFT JOIN bot_access a ON a.user_id = u.id WHERE u.id = $1";
const ENSURE_ROW = "INSERT INTO bot_access (user_id, status, created_at) VALUES ($1, 'WAITLISTED', $2) ON CONFLICT (user_id) DO NOTHING";
const ADMIT_DIRECT = "UPDATE bot_access SET status = 'ADMITTED', source = $4, invites_left = $2, admitted_at = $3 WHERE user_id = $1 AND status = 'WAITLISTED'";
// The caller's own row is locked first, so a double tap re-reads it as ADMITTED and takes no second seat.
const TAKE_SEAT = `WITH me AS (SELECT user_id FROM bot_access WHERE user_id = $1 AND status = 'WAITLISTED' FOR UPDATE),
  seat AS (UPDATE bot_open_seats SET taken = taken + 1 WHERE id = 1 AND taken < $2 AND EXISTS (SELECT 1 FROM me) RETURNING taken)
  UPDATE bot_access a SET status = 'ADMITTED', source = 'OPEN', seat = seat.taken, invites_left = $3, admitted_at = $4
  FROM seat WHERE a.user_id = $1`;
const CLAIM_INVITE = `WITH me AS (SELECT user_id FROM bot_access WHERE user_id = $2 AND status = 'WAITLISTED' FOR UPDATE),
  claimed AS (UPDATE bot_invites SET used_by = $2, used_at = $3 WHERE code = $1 AND used_at IS NULL AND EXISTS (SELECT 1 FROM me) RETURNING code)
  UPDATE bot_access a SET status = 'ADMITTED', source = 'INVITE', invites_left = $4, admitted_at = $3
  FROM claimed WHERE a.user_id = $2 RETURNING a.user_id`;
const INVITE = "SELECT used_at FROM bot_invites WHERE code = $1";
const CREATE_INVITE = `WITH me AS (UPDATE bot_access SET invites_left = invites_left - 1 WHERE user_id = $1 AND status = 'ADMITTED' AND invites_left > 0 RETURNING user_id)
  INSERT INTO bot_invites (code, inviter_id, created_at) SELECT $2, user_id, $3 FROM me RETURNING code, created_at, used_at`;
const LIST_INVITES = "SELECT code, created_at, used_at FROM bot_invites WHERE inviter_id = $1 ORDER BY created_at, code";

type State = { phone: string | null; status: "NONE" | "WAITLISTED" | "ADMITTED"; row: Row | null };

const personal = (ctx: Ctx): void => {
  if (ctx.user.accountType === "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "push-bot is for personal accounts");}
};

const stateOf = async (ctx: Ctx): Promise<State> => {
  const row = await one(ctx.deps.query, STATE, [ctx.user.id]);
  const phone = row?.phone ? String(row.phone) : null;
  const status = row?.status === "ADMITTED" || row?.status === "WAITLISTED" ? row.status : "NONE";
  return { phone, status, row };
};

const accessDto = ({ phone, status, row }: State) => ({
  status,
  source: status === "ADMITTED" ? String(row?.source) : null,
  invitesLeft: status === "ADMITTED" ? Number(row?.invites_left ?? 0) : 0,
  phoneVerified: phone !== null,
  joinedAt: status === "NONE" ? null : ts(row?.created_at),
  admittedAt: status === "ADMITTED" ? ts(row?.admitted_at) : null,
});

const inviteDto = (row: Row) => ({
  code: String(row.code),
  url: inviteUrl(String(row.code)),
  createdAt: ts(row.created_at),
  usedAt: ts(row.used_at),
});

const verifiedPhone = (state: State): string => {
  if (!state.phone) {throw new HttpError(403, "PHONE_REQUIRED", "verify a phone number first");}
  return state.phone;
};

const accessRequired = (): HttpError => new HttpError(403, "BOT_ACCESS_REQUIRED", "push-bot access is required");

const reply = async (ctx: Ctx): Promise<Response> => data(200, accessDto(await stateOf(ctx)), ctx.rid);

/** The one place a direct entry (staff, paid plan, open switch) is judged. True once the account is admitted by it; no row is made when none applies. */
const admitDirect = async (ctx: Ctx, phone: string): Promise<boolean> => {
  const source = directSource(ctx.env, phone, ctx.user.plan);
  if (!source) {return false;}
  const now = ctx.now.toISOString();
  await query(ctx.deps.query, ENSURE_ROW, [ctx.user.id, now]);
  await query(ctx.deps.query, ADMIT_DIRECT, [ctx.user.id, INVITES_PER_MEMBER, now, source]);
  return true;
};

/** Judges a waitlisted account again, so a plan bought or the open switch turned on admits it without a join. Never-joined accounts stay NONE. */
const getAccess = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const state = await stateOf(ctx);
  if (state.status === "WAITLISTED" && state.phone) {await admitDirect(ctx, state.phone);}
  return reply(ctx);
};

/** Admits staff, live paid plans and (with BOT_ACCESS_OPEN) everyone without a seat; others take an open seat while they last or wait. Admission outlives the plan. Repeating it is safe. */
const join = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const state = await stateOf(ctx);
  const phone = verifiedPhone(state);
  if (state.status === "ADMITTED") {return reply(ctx);}
  if (!(await admitDirect(ctx, phone))) {
    const now = ctx.now.toISOString();
    await query(ctx.deps.query, ENSURE_ROW, [ctx.user.id, now]);
    await query(ctx.deps.query, TAKE_SEAT, [ctx.user.id, OPEN_SEATS, INVITES_PER_MEMBER, now]);
  }
  return reply(ctx);
};

/** Spends one invite on the caller. An admitted caller, and one a direct entry admits, spends nothing; a failed code still leaves the caller on the waitlist. */
const redeem = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const code = parseInviteCode((await readObject(ctx.request)).code);
  if (!code) {throw fieldError("code", "must be an invite code");}
  if (!(await allow(ctx.deps.query, "bot-redeem", ctx.user.id, REDEEM_PER_HOUR, ctx.now.getTime(), 1, HOUR_MINUTES))) {
    throw new HttpError(429, "RATE_LIMITED", "too many attempts", { reason: "TOO_MANY_ATTEMPTS", maxAttempts: REDEEM_PER_HOUR });
  }
  const state = await stateOf(ctx);
  const phone = verifiedPhone(state);
  if (state.status === "ADMITTED" || await admitDirect(ctx, phone)) {return reply(ctx);}
  const now = ctx.now.toISOString();
  await query(ctx.deps.query, ENSURE_ROW, [ctx.user.id, now]);
  if (await one(ctx.deps.query, CLAIM_INVITE, [code, ctx.user.id, now, INVITES_PER_MEMBER])) {return reply(ctx);}
  const invite = await one(ctx.deps.query, INVITE, [code]);
  if (!invite) {throw new HttpError(404, "NOT_FOUND", "invite not found");}
  const after = await stateOf(ctx);
  if (after.status === "ADMITTED") {return data(200, accessDto(after), ctx.rid);}
  throw new HttpError(409, "INVITE_USED", "invite was already used");
};

const listInvites = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const rows = await query(ctx.deps.query, LIST_INVITES, [ctx.user.id]);
  return data(200, rows.rows.map(inviteDto), ctx.rid);
};

const insertInvite = async (ctx: Ctx): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query, CREATE_INVITE, [ctx.user.id, newInviteCode(), ctx.now.toISOString()]);
  } catch (error) {
    if (!isUnique(error)) {throw error;}
    return one(ctx.deps.query, CREATE_INVITE, [ctx.user.id, newInviteCode(), ctx.now.toISOString()]);
  }
};

const createInvite = async (ctx: Ctx): Promise<Response> => {
  personal(ctx);
  const row = await insertInvite(ctx);
  if (row) {return data(201, inviteDto(row), ctx.rid);}
  if ((await stateOf(ctx)).status !== "ADMITTED") {throw accessRequired();}
  throw new HttpError(409, "INVITE_LIMIT", "no invites left", { limit: INVITES_PER_MEMBER });
};

export const dispatchBotAccess = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === ACCESS_PATH && method === "GET") {return getAccess(ctx);}
  if (path === ACCESS_PATH && method === "POST") {return join(ctx);}
  if (path === INVITES_PATH && method === "GET") {return listInvites(ctx);}
  if (path === INVITES_PATH && method === "POST") {return createInvite(ctx);}
  if (path === REDEEM_PATH && method === "POST") {return redeem(ctx);}
  return null;
};
