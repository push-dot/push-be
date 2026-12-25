import { isUndefinedColumn, isUnique, one, query } from "../db.ts";
import type { Row } from "../db.ts";
import { requireCompanyMail } from "../free-mail.ts";
import { HttpError, data, noContent, randomToken, sha256Hex } from "../http.ts";
import { createMailer } from '../mail/mailer.ts';
import type { Mailer } from '../mail/mailer.ts';
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { SEATS_USED, lockedCompany, requireAdmin, planOf, usedOf, seatLimit, loadMine, notFound, requireEmployer } from "./company-shared.ts";

const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_SEAT = `WHERE (${SEATS_USED}) < $7`;
const RESEND_COOLDOWN_MS = 60 * 1000;
const ACCEPT_INVITE = "WITH claimed AS (UPDATE company_invites SET accepted_at = $3 WHERE id = $1 AND accepted_at IS NULL RETURNING company_id) INSERT INTO company_members (company_id, user_id, role, created_at) SELECT company_id, $2, 'MEMBER', $3 FROM claimed RETURNING company_id";

const mailerOf = (ctx: Ctx): Mailer => ctx.deps.mailer ?? createMailer(ctx.env, ctx.deps.fetch);

const originOf = (ctx: Ctx): string => (ctx.env.APP_WEB_ORIGIN || "http://localhost:5174").replace(/\/+$/, "");

const requireEmail = (value: unknown): string => {
  if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be an email", { field: "email" });
  }
  return value.trim().toLowerCase();
};

type InviteReason = "INVALID" | "EXPIRED" | "ACCEPTED" | "COMPANY_DELETING" | "EMAIL_MISMATCH" | "ALREADY_MEMBER";

const inviteFail = (
  status: number,
  code: string,
  message: string,
  reason: InviteReason,
  expired?: { companyName?: unknown; inviterName?: unknown; expiresAt?: string | null },
): HttpError => new HttpError(status, code, message, reason === "EXPIRED"
  ? {
      reason,
      companyName: (expired?.companyName === null || expired?.companyName === undefined) ? "" : String(expired.companyName),
      inviterName: (expired?.inviterName === null || expired?.inviterName === undefined) ? "" : String(expired.inviterName),
      expiresAt: expired?.expiresAt ?? null,
    }
  : { reason });

const sendInvite = async (ctx: Ctx, email: string, raw: string): Promise<void> => {
  const url = `${originOf(ctx)}/invites/${raw}`;
  await mailerOf(ctx).send({
    to: email,
    subject: "[Push] 회사 초대",
    text: `회사 멤버로 초대받았어요. 아래 링크를 열어 초대를 수락해 주세요.\n${url}`,
    html: `<p>회사 멤버로 초대받았어요. 아래 링크를 열어 초대를 수락해 주세요.</p><p><a href="${url}">${url}</a></p>`,
    idempotencyKey: raw,
  });
};

const insertInvite = async (
  ctx: Ctx,
  inviteId: string,
  companyId: string,
  email: string,
  hash: string,
  expires: string,
  nowIso: string,
  limit: number,
) => {
  const params = [inviteId, companyId, email, hash, expires, nowIso, limit, ctx.user.id];
  try {
    return await lockedCompany(ctx, companyId, (q) => query(q,
      `INSERT INTO company_invites (id, company_id, email, token_hash, expires_at, accepted_at, inviter_user_id)
       SELECT $1, $2, $3, $4, $5, NULL, $8
       ${INVITE_SEAT}`,
      params));
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    return await lockedCompany(ctx, companyId, (q) => query(q,
      `INSERT INTO company_invites (id, company_id, email, token_hash, expires_at, accepted_at)
       SELECT $1, $2, $3, $4, $5, NULL
       ${INVITE_SEAT}`,
      params.slice(0, 7)));
  }
};

const updateInviteToken = async (ctx: Ctx, id: string, hash: string, expires: string): Promise<void> => {
  try {
    await query(ctx.deps.query,
      "UPDATE company_invites SET token_hash = $2, expires_at = $3, inviter_user_id = $4 WHERE id = $1",
      [id, hash, expires, ctx.user.id]);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    await query(ctx.deps.query,
      "UPDATE company_invites SET token_hash = $2, expires_at = $3 WHERE id = $1",
      [id, hash, expires]);
  }
};

const restoreInvite = async (ctx: Ctx, id: string, row: Row): Promise<void> => {
  await query(ctx.deps.query,
    "UPDATE company_invites SET token_hash = $2, expires_at = $3 WHERE id = $1",
    [id, row.token_hash, row.expires_at]);
};

// A live invite already holds its seat; a lapsed one must win a seat again, and the cooldown reads the last send off expires_at.
const RESEND_GUARD = `WHERE id = $1 AND company_id = $2 AND accepted_at IS NULL AND expires_at <= $5
       AND (expires_at > $6 OR (${SEATS_USED}) < $7)`;

const claimResend = async (ctx: Ctx, id: string, companyId: string, hash: string, expires: string, limit: number): Promise<boolean> => {
  const cutoff = new Date(ctx.now.getTime() + INVITE_MS - RESEND_COOLDOWN_MS).toISOString();
  const params = [id, companyId, hash, expires, cutoff, ctx.now.toISOString(), limit];
  let claimed;
  try {
    claimed = await lockedCompany(ctx, companyId, (q) => query(q,
      `UPDATE company_invites SET token_hash = $3, expires_at = $4, inviter_user_id = $8 ${RESEND_GUARD}`,
      [...params, ctx.user.id]));
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    claimed = await lockedCompany(ctx, companyId, (q) => query(q, `UPDATE company_invites SET token_hash = $3, expires_at = $4 ${RESEND_GUARD}`, params));
  }
  return (claimed.rowCount ?? 0) > 0;
};

// shortcut: there is no created_at column, and re-sending rotates the expiry, so this is the last send. Add a column if sends need a history.
const inviteJson = (row: Row) => ({
  id: String(row.id),
  email: (row.email === null || row.email === undefined) ? "" : String(row.email),
  expiresAt: ts(row.expires_at),
  invitedAt: ts(new Date(Date.parse(String(row.expires_at)) - INVITE_MS)),
});

export const invite = async (ctx: Ctx): Promise<Response> => {
  const mine = await requireAdmin(ctx);
  const body = await readObject(ctx.request);
  const email = requireEmail(body.email);
  requireCompanyMail(email);
  const companyId = String(mine.id);
  const member = await one(ctx.deps.query,
    "SELECT m.user_id FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND lower(u.email) = lower($2)",
    [companyId, email]);
  if (member) {throw new HttpError(409, "CONFLICT", "already a member");}
  const nowIso = ctx.now.toISOString();
  const pending = await one(ctx.deps.query,
    "SELECT id, token_hash, expires_at FROM company_invites WHERE company_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL AND expires_at > $3",
    [companyId, email, nowIso]);
  const raw = randomToken();
  const hash = await sha256Hex(raw);
  const expires = new Date(ctx.now.getTime() + INVITE_MS).toISOString();
  if (pending) {
    // Stored before it is mailed, so no link goes out that does not work; a failed mail puts the earlier one back.
    await updateInviteToken(ctx, String(pending.id), hash, expires);
    try {
      await sendInvite(ctx, email, raw);
    } catch {
      await restoreInvite(ctx, String(pending.id), pending);
      throw new HttpError(502, "PROVIDER_ERROR", "invite mail failed");
    }
    return data(201, { email }, ctx.rid);
  }
  const plan = planOf(mine.plan);
  if (usedOf(mine) >= seatLimit(plan)) {throw new HttpError(403, "SEAT_LIMIT", "seat limit reached");}
  const inviteId = crypto.randomUUID();
  const inserted = await insertInvite(ctx, inviteId, companyId, email, hash, expires, nowIso, seatLimit(plan));
  if ((inserted.rowCount ?? 0) === 0) {throw new HttpError(403, "SEAT_LIMIT", "seat limit reached");}
  try {
    await sendInvite(ctx, email, raw);
  } catch {
    await query(ctx.deps.query, "DELETE FROM company_invites WHERE id = $1", [inviteId]);
    throw new HttpError(502, "PROVIDER_ERROR", "invite mail failed");
  }
  return data(201, { email }, ctx.rid);
};

export const listInvites = async (ctx: Ctx): Promise<Response> => {
  const mine = await loadMine(ctx);
  const rows = await query(ctx.deps.query,
    "SELECT id, email, expires_at FROM company_invites WHERE company_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY expires_at ASC, id ASC",
    [String(mine.id), ctx.now.toISOString()]);
  return data(200, rows.rows.map(inviteJson), ctx.rid);
};

export const resendInvite = async (ctx: Ctx, id: string): Promise<Response> => {
  const mine = await requireAdmin(ctx);
  const row = await one(ctx.deps.query,
    "SELECT id, email, token_hash, expires_at FROM company_invites WHERE id = $1::uuid AND company_id = $2::uuid AND accepted_at IS NULL",
    [id, String(mine.id)]);
  if (!row) {throw notFound();}
  const lapsed = Date.parse(String(row.expires_at)) <= ctx.now.getTime();
  const wait = Math.ceil((Date.parse(String(row.expires_at)) - INVITE_MS + RESEND_COOLDOWN_MS - ctx.now.getTime()) / 1000);
  if (wait > 0) {throw new HttpError(429, "RATE_LIMITED", "resend cooldown", { retryAfterSec: wait });}
  const limit = seatLimit(planOf(mine.plan));
  const email = (row.email === null || row.email === undefined) ? "" : String(row.email);
  const raw = randomToken();
  const expires = new Date(ctx.now.getTime() + INVITE_MS).toISOString();
  // The claim comes first so two concurrent resends cannot both win the last seat or double-mail.
  if (!await claimResend(ctx, id, String(mine.id), await sha256Hex(raw), expires, limit)) {
    if (lapsed) {throw new HttpError(403, "SEAT_LIMIT", "seat limit reached");}
    throw new HttpError(429, "RATE_LIMITED", "resend cooldown", { retryAfterSec: RESEND_COOLDOWN_MS / 1000 });
  }
  try {
    await sendInvite(ctx, email, raw);
  } catch {
    await restoreInvite(ctx, id, row);
    throw new HttpError(502, "PROVIDER_ERROR", "invite mail failed");
  }
  return data(200, inviteJson({ id, email, expires_at: expires }), ctx.rid);
};

export const deleteInvite = async (ctx: Ctx, id: string): Promise<Response> => {
  const mine = await requireAdmin(ctx);
  const deleted = await query(ctx.deps.query,
    "DELETE FROM company_invites WHERE id = $1::uuid AND company_id = $2::uuid AND accepted_at IS NULL",
    [id, String(mine.id)]);
  if ((deleted.rowCount ?? 0) === 0) {throw notFound();}
  return noContent(ctx.rid);
};

const loadInvitePreview = async (ctx: Ctx, hash: string): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query,
      "SELECT i.id, i.company_id, i.email, i.expires_at, i.accepted_at, i.inviter_user_id, c.name AS company_name, c.deletion_requested_at FROM company_invites i JOIN companies c ON c.id = i.company_id WHERE i.token_hash = $1",
      [hash]);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    return await one(ctx.deps.query,
      "SELECT i.id, i.company_id, i.email, i.expires_at, i.accepted_at, c.name AS company_name, c.deletion_requested_at FROM company_invites i JOIN companies c ON c.id = i.company_id WHERE i.token_hash = $1",
      [hash]);
  }
};

const namedMember = (row: Row) => ({
  name: (row.display_name === null || row.display_name === undefined) ? "" : String(row.display_name),
  role: String(row.role),
});

const earliestAdmin = async (ctx: Ctx, companyId: string) => {
  const row = await one(ctx.deps.query,
    "SELECT u.display_name, m.role FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.role = 'ADMIN' ORDER BY m.created_at ASC, m.user_id ASC LIMIT 1",
    [companyId]);
  if (!row) {return null;}
  return namedMember(row);
};

const inviterOf = async (ctx: Ctx, row: Row) => {
  const companyId = String(row.company_id);
  if ((row.inviter_user_id !== null && row.inviter_user_id !== undefined)) {
    const user = await one(ctx.deps.query,
      "SELECT u.display_name, m.role FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 AND m.user_id = $2",
      [companyId, String(row.inviter_user_id)]);
    if (user) {return namedMember(user);}
  }
  return earliestAdmin(ctx, companyId);
};

const expiredDetails = async (ctx: Ctx, row: Row) => {
  const inviter = await inviterOf(ctx, row);
  const expires = Date.parse(String(row.expires_at));
  return {
    companyName: row.company_name,
    inviterName: inviter?.name ?? "",
    expiresAt: Number.isNaN(expires) ? null : ts(row.expires_at),
  };
};

export const previewInvite = async (ctx: Ctx, token: string): Promise<Response> => {
  const row = await loadInvitePreview(ctx, await sha256Hex(token));
  if (!row) {throw inviteFail(404, "NOT_FOUND", "resource not found", "INVALID");}
  if ((row.accepted_at !== null && row.accepted_at !== undefined)) {throw inviteFail(404, "NOT_FOUND", "resource not found", "ACCEPTED");}
  if ((row.deletion_requested_at !== null && row.deletion_requested_at !== undefined)) {throw inviteFail(404, "NOT_FOUND", "resource not found", "COMPANY_DELETING");}
  const expires = Date.parse(String(row.expires_at));
  if (Number.isNaN(expires) || ctx.now.getTime() > expires) {
    throw inviteFail(404, "NOT_FOUND", "resource not found", "EXPIRED", await expiredDetails(ctx, row));
  }
  const inviter = await inviterOf(ctx, row);
  if (!inviter) {throw inviteFail(404, "NOT_FOUND", "resource not found", "INVALID");}
  return data(200, {
    companyName: (row.company_name === null || row.company_name === undefined) ? "" : String(row.company_name),
    inviterName: inviter.name,
    inviterRole: inviter.role,
    email: (row.email === null || row.email === undefined) ? "" : String(row.email),
    expiresAt: ts(row.expires_at),
  }, ctx.rid);
};

export const acceptInvite = async (ctx: Ctx, token: string): Promise<Response> => {
  requireEmployer(ctx);
  const inviteRow = await loadInvitePreview(ctx, await sha256Hex(token));
  if (!inviteRow) {throw inviteFail(404, "NOT_FOUND", "resource not found", "INVALID");}
  if ((inviteRow.accepted_at !== null && inviteRow.accepted_at !== undefined)) {throw inviteFail(409, "CONFLICT", "invite already accepted", "ACCEPTED");}
  if ((inviteRow.deletion_requested_at !== null && inviteRow.deletion_requested_at !== undefined)) {throw inviteFail(409, "CONFLICT", "company is pending deletion", "COMPANY_DELETING");}
  const expires = Date.parse(String(inviteRow.expires_at));
  if (Number.isNaN(expires) || ctx.now.getTime() > expires) {
    throw inviteFail(404, "NOT_FOUND", "resource not found", "EXPIRED", await expiredDetails(ctx, inviteRow));
  }
  const [user, membership] = await Promise.all([
    one(ctx.deps.query, "SELECT email FROM users WHERE id = $1", [ctx.user.id]),
    one(ctx.deps.query, "SELECT company_id FROM company_members WHERE user_id = $1", [ctx.user.id]),
  ]);
  const actual = (user?.email === null || user?.email === undefined) ? "" : String(user.email).trim().toLowerCase();
  const expected = String(inviteRow.email ?? "").trim().toLowerCase();
  if (!actual || actual !== expected) {throw inviteFail(403, "FORBIDDEN", "invite email does not match", "EMAIL_MISMATCH");}
  if (membership) {throw inviteFail(409, "CONFLICT", "already in a company", "ALREADY_MEMBER");}
  let joined: Row | null;
  try {
    joined = await one(ctx.deps.query, ACCEPT_INVITE, [String(inviteRow.id), ctx.user.id, ctx.now.toISOString()]);
  } catch (error) {
    if (isUnique(error)) {throw inviteFail(409, "CONFLICT", "already in a company", "ALREADY_MEMBER");}
    throw error;
  }
  if (!joined) {throw inviteFail(409, "CONFLICT", "invite already accepted", "ACCEPTED");}
  return noContent(ctx.rid);
};
