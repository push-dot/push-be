import { outside } from "../outside.ts";
import { boundTransaction, lockOwner } from "../billing/credits.ts";
import { isLockTimeout, isUndefinedColumn, isUnique, one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { requireCompanyMail } from "../free-mail.ts";
import type { JsonObject } from "../json.ts";
import { HttpError, codePoints, data, noContent, randomToken, sha256Hex } from "../http.ts";
import { createMailer } from '../mail/mailer.ts';
import type { Mailer } from '../mail/mailer.ts';
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
const NOT_VERIFIED = "사업자 정보를 확인하지 못했어요. 개업 직후라면 1–2일 뒤 다시 시도해 주세요";
const MINE = "SELECT c.id, c.b_no, c.name, c.plan, c.verified_at, m.role, (SELECT count(*) FROM company_members mm WHERE mm.company_id = c.id AND mm.role = 'MEMBER') AS member_count, (SELECT count(*) FROM company_invites i WHERE i.company_id = c.id AND i.accepted_at IS NULL AND i.expires_at > $2) AS invite_count FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1";
const MINE_PROFILE = "SELECT c.id, c.b_no, c.name, c.plan, c.verified_at, c.logo_key, c.industry, c.website, c.intro, c.representative_name, to_jsonb(c)->>'legal_name' AS legal_name, m.role, (SELECT count(*) FROM company_members mm WHERE mm.company_id = c.id AND mm.role = 'MEMBER') AS member_count, (SELECT count(*) FROM company_invites i WHERE i.company_id = c.id AND i.accepted_at IS NULL AND i.expires_at > $2) AS invite_count FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1";
const IMAGE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const PROFILE_KEYS = new Set(["logoKey", "industry", "website", "intro", "representativeName", "legalName"]);
const SEATS_USED = `(SELECT count(*) FROM company_members WHERE company_id = $2 AND role = 'MEMBER')
       + (SELECT count(*) FROM company_invites WHERE company_id = $2 AND accepted_at IS NULL AND expires_at > $6)`;
const INVITE_SEAT = `WHERE (${SEATS_USED}) < $7`;
const RESEND_COOLDOWN_MS = 60 * 1000;

const TRANSFER_ADMIN = "UPDATE company_members SET role = CASE WHEN user_id = $2 THEN 'ADMIN' ELSE 'MEMBER' END WHERE company_id = $1 AND (user_id = $2 OR role = 'ADMIN')";
const ACCEPT_INVITE = "WITH claimed AS (UPDATE company_invites SET accepted_at = $3 WHERE id = $1 AND accepted_at IS NULL RETURNING company_id) INSERT INTO company_members (company_id, user_id, role, created_at) SELECT company_id, $2, 'MEMBER', $3 FROM claimed RETURNING company_id";

const mailerOf = (ctx: Ctx): Mailer => ctx.deps.mailer ?? createMailer(ctx.env, ctx.deps.fetch);

const originOf = (ctx: Ctx): string => (ctx.env.APP_WEB_ORIGIN || "http://localhost:5174").replace(/\/+$/, "");

const seatLimit = (plan: unknown): number => {
  if (plan === "PRO") {return 2;}
  if (plan === "ULTRA") {return 5;}
  return 0;
};

const planOf = (value: unknown): "BASIC" | "PRO" | "ULTRA" | null => {
  if (value === "BASIC" || value === "PRO" || value === "ULTRA") {return value;}
  return null;
};

const usedOf = (row: Row): number => Number(row.member_count ?? 0) + Number(row.invite_count ?? 0);

const imageUrl = (key: unknown): string | null => {
  if ((key === null || key === undefined) || key === "") {return null;}
  return "/api/v1/uploads/images/" + encodeURIComponent(String(key));
};

const textOrNull = (value: unknown): string | null => (value === null || value === undefined) ? null : String(value);

const companyJson = (row: Row) => {
  const plan = planOf(row.plan);
  const base = {
    id: String(row.id),
    bNo: (row.b_no === null || row.b_no === undefined) ? "" : String(row.b_no),
    name: String(row.name ?? ""),
    plan,
    verifiedAt: (row.verified_at === null || row.verified_at === undefined) ? null : ts(row.verified_at),
    role: String(row.role),
    seats: { used: usedOf(row), limit: seatLimit(plan) },
  };
  if (!("logo_key" in row)) {return base;}
  return {
    ...base,
    logoKey: textOrNull(row.logo_key),
    logoUrl: imageUrl(row.logo_key),
    industry: textOrNull(row.industry),
    website: textOrNull(row.website),
    intro: textOrNull(row.intro),
    representativeName: textOrNull(row.representative_name),
    legalName: textOrNull(row.legal_name),
  };
};

const invalid = (field: string): HttpError => new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field });

const optionalText = (value: unknown, field: string, max: number): string | null => {
  if (value === null) {return null;}
  if (typeof value !== "string" || codePoints(value) < 1 || codePoints(value) > max) {throw invalid(field);}
  return value;
};

const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && Boolean(url.hostname);
  } catch {
    return false;
  }
};

const legalNameOf = (value: unknown): string | null => {
  if (value === null) {return null;}
  if (typeof value !== "string") {throw invalid("legalName");}
  const text = value.trim();
  if (text === "") {return null;}
  if (codePoints(text) > 120) {throw invalid("legalName");}
  return text;
};

const logoKeyOf = (value: unknown): string | null => {
  if (value === null) {return null;}
  if (typeof value !== "string" || !IMAGE_KEY.test(value) || value.includes("..")) {throw invalid("logoKey");}
  return value;
};

const websiteOf = (value: unknown): string | null => {
  if (value === null) {return null;}
  if (typeof value !== "string" || codePoints(value) < 1 || codePoints(value) > 2000 || !httpUrl(value)) {throw invalid("website");}
  return value;
};

const requireEmployer = (ctx: Ctx): void => {
  if (ctx.user.accountType !== "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "employer account required");}
};

const fieldText = (body: JsonObject, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: key });
  }
  return value.trim();
};

const requireEmail = (value: unknown): string => {
  if (typeof value !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be an email", { field: "email" });
  }
  return value.trim().toLowerCase();
};

const businessError = (reason: "MISMATCH" | "SUSPENDED" | "CLOSED"): HttpError =>
  new HttpError(422, "BUSINESS_NOT_VERIFIED", NOT_VERIFIED, { reason });

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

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

const rowOf = (body: unknown): JsonObject | null => {
  if (!body || typeof body !== "object" || !("data" in body)) {return null;}
  const list: unknown = body.data;
  if (!Array.isArray(list) || list.length === 0) {return null;}
  const row: unknown = list[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) {return null;}
  return Object.fromEntries(Object.entries(row));
};

export const postNts = async (ctx: Ctx, url: string, payload: unknown): Promise<JsonObject | null> => {
  const fetchImpl = outside(ctx.deps.fetch ?? fetch, "nts");
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "nts request failed");
  }
  if (!res.ok) {throw new HttpError(502, "PROVIDER_ERROR", "nts request failed");}
  try {
    const parsed: unknown = await res.json();
    return rowOf(parsed);
  } catch {
    throw new HttpError(502, "PROVIDER_ERROR", "nts request failed");
  }
};

const loadMine = async (ctx: Ctx): Promise<Row> => {
  const params = [ctx.user.id, ctx.now.toISOString()];
  try {
    const row = await one(ctx.deps.query, MINE_PROFILE, params);
    if (!row) {throw notFound();}
    return row;
  } catch (error) {
    if (error instanceof HttpError) {throw error;}
    if (!isUndefinedColumn(error)) {throw error;}
  }
  const row = await one(ctx.deps.query, MINE, params);
  if (!row) {throw notFound();}
  return row;
};

const requireAdmin = async (ctx: Ctx): Promise<Row> => {
  const row = await loadMine(ctx);
  if (String(row.role) !== "ADMIN") {throw new HttpError(403, "FORBIDDEN", "admin required");}
  return row;
};

/** Writes that rest on who is in the company take its row first, one at a time, and read under that lock. */
const lockedCompany = async <T>(ctx: Ctx, companyId: string, work: (q: Query) => Promise<T>): Promise<T> => {
  const run = async (q: Query): Promise<T> => {
    await boundTransaction(q, "3s");
    await lockOwner(q, "EMPLOYER", companyId);
    return work(q);
  };
  try {
    return await (ctx.deps.transaction ? ctx.deps.transaction(run) : run(ctx.deps.query));
  } catch (error) {
    // Nothing was written; the client retries.
    if (isLockTimeout(error)) {throw new HttpError(429, "RATE_LIMITED", "too many requests", { retryAfterSec: 1 });}
    throw error;
  }
};

const asQuery = (ctx: Ctx, q: Query): Ctx => ({ ...ctx, deps: { ...ctx.deps, query: q } });

// Only runs the legal_name statement when a value is given; a missing column (code before migration 0040) falls back to the old statement.
const withLegalName = async <T>(legalName: string | null, withColumn: () => Promise<T>, without: () => Promise<T>): Promise<T> => {
  if ((legalName === null || legalName === undefined)) {return without();}
  try {
    return await withColumn();
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    return without();
  }
};

export type Business = { bNo: string; startDt: string; pNm: string; bNm: string; legalName: string | null };

export const readBusiness = (body: JsonObject): Business => {
  const bNo = fieldText(body, "bNo");
  const startDt = fieldText(body, "startDt");
  const pNm = fieldText(body, "pNm");
  const bNm = fieldText(body, "bNm");
  const legalName = "legalName" in body ? legalNameOf(body.legalName) : null;
  if (!/^\d{10}$/.test(bNo)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "bNo" });}
  if (!/^\d{8}$/.test(startDt)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "startDt" });}
  return { bNo, startDt, pNm, bNm, legalName };
};

/** Asks the NTS that the business matches and is open. 503 NOT_CONFIGURED, 502 PROVIDER_ERROR, 422 BUSINESS_NOT_VERIFIED. */
export const checkBusiness = async (ctx: Ctx, { bNo, startDt, pNm, bNm }: Business): Promise<void> => {
  const key = ctx.env.NTS_SERVICE_KEY;
  if (!key) {throw new HttpError(503, "NOT_CONFIGURED", "nts is not configured");}
  const validated = await postNts(
    ctx,
    `https://api.odcloud.kr/api/nts-businessman/v1/validate?serviceKey=${encodeURIComponent(key)}`,
    { businesses: [{ b_no: bNo, start_dt: startDt, p_nm: pNm, b_nm: bNm }] },
  );
  if (!validated || validated.valid !== "01") {throw businessError("MISMATCH");}
  const status = await postNts(
    ctx,
    `https://api.odcloud.kr/api/nts-businessman/v1/status?serviceKey=${encodeURIComponent(key)}`,
    { b_no: [bNo] },
  );
  const code = status?.b_stt_cd;
  if (code === "02") {throw businessError("SUSPENDED");}
  if (code === "03") {throw businessError("CLOSED");}
  if (code !== "01") {throw businessError("MISMATCH");}
};

const verifyBusiness = async (ctx: Ctx): Promise<Response> => {
  requireEmployer(ctx);
  const business = readBusiness(await readObject(ctx.request));
  const { bNo, bNm, legalName } = business;
  const existing = await one(ctx.deps.query,
    "SELECT m.company_id, m.role, c.verified_at FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1",
    [ctx.user.id]);
  const shell = (existing !== null && existing !== undefined) && (existing.verified_at === null || existing.verified_at === undefined) && String(existing.role) === "ADMIN";
  if (existing && !shell) {throw new HttpError(409, "CONFLICT", "already in a company");}
  await checkBusiness(ctx, business);
  const now = ctx.now.toISOString();
  if (shell && existing) {
    const companyId = String(existing.company_id);
    try {
      const updated = await withLegalName(legalName,
        () => query(ctx.deps.query,
          "UPDATE companies SET b_no = $2, name = $3, verified_at = $4, legal_name = $5 WHERE id = $1 AND verified_at IS NULL",
          [companyId, bNo, bNm, now, legalName]),
        () => query(ctx.deps.query,
          "UPDATE companies SET b_no = $2, name = $3, verified_at = $4 WHERE id = $1 AND verified_at IS NULL",
          [companyId, bNo, bNm, now]));
      if ((updated.rowCount ?? 0) === 0) {throw new HttpError(409, "CONFLICT", "already in a company");}
    } catch (error) {
      if (error instanceof HttpError) {throw error;}
      if (isUnique(error)) {throw new HttpError(409, "COMPANY_EXISTS", "company already exists");}
      throw error;
    }
    return data(201, {
      id: companyId,
      bNo,
      name: bNm,
      plan: null,
      verifiedAt: ts(ctx.now),
      role: "ADMIN",
      seats: { used: 0, limit: 0 },
      legalName,
    }, ctx.rid);
  }
  const companyId = crypto.randomUUID();
  try {
    await withLegalName(legalName,
      () => query(ctx.deps.query,
        "INSERT INTO companies (id, b_no, name, verified_at, plan, created_at, legal_name) VALUES ($1,$2,$3,$4,NULL,$5,$6)",
        [companyId, bNo, bNm, now, now, legalName]),
      () => query(ctx.deps.query,
        "INSERT INTO companies (id, b_no, name, verified_at, plan, created_at) VALUES ($1,$2,$3,$4,NULL,$5)",
        [companyId, bNo, bNm, now, now]));
  } catch (error) {
    if (isUnique(error)) {throw new HttpError(409, "COMPANY_EXISTS", "company already exists");}
    throw error;
  }
  try {
    await query(ctx.deps.query,
      "INSERT INTO company_members (company_id, user_id, role, created_at) VALUES ($1,$2,$3,$4)",
      [companyId, ctx.user.id, "ADMIN", now]);
  } catch (error) {
    await query(ctx.deps.query, "DELETE FROM companies WHERE id = $1", [companyId]);
    if (isUnique(error)) {throw new HttpError(409, "CONFLICT", "already in a company");}
    throw error;
  }
  return data(201, {
    id: companyId,
    bNo,
    name: bNm,
    plan: null,
    verifiedAt: ts(ctx.now),
    role: "ADMIN",
    seats: { used: 0, limit: 0 },
    legalName,
  }, ctx.rid);
};

const myCompany = async (ctx: Ctx): Promise<Response> => data(200, companyJson(await loadMine(ctx)), ctx.rid);

const listMembers = async (ctx: Ctx): Promise<Response> => {
  const mine = await loadMine(ctx);
  const rows = await query(ctx.deps.query,
    "SELECT m.user_id, u.email, u.display_name, m.role, m.created_at FROM company_members m JOIN users u ON u.id = m.user_id WHERE m.company_id = $1 ORDER BY m.created_at ASC, m.user_id ASC",
    [String(mine.id)]);
  return data(200, rows.rows.map((row) => ({
    userId: String(row.user_id),
    email: (row.email === null || row.email === undefined) ? "" : String(row.email),
    displayName: (row.display_name === null || row.display_name === undefined) ? "" : String(row.display_name),
    role: String(row.role),
    joinedAt: ts(row.created_at),
  })), ctx.rid);
};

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

const invite = async (ctx: Ctx): Promise<Response> => {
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

const patchCompany = async (ctx: Ctx): Promise<Response> => {
  const mine = await requireAdmin(ctx);
  const body = await readObject(ctx.request);
  for (const key of Object.keys(body)) {
    if (!PROFILE_KEYS.has(key)) {throw invalid(key);}
  }
  const changes: Array<[string, unknown]> = [];
  const add = (column: string, value: unknown) => changes.push([column, value]);
  if ("logoKey" in body) {add("logo_key", logoKeyOf(body.logoKey));}
  if ("industry" in body) {add("industry", optionalText(body.industry, "industry", 80));}
  if ("website" in body) {add("website", websiteOf(body.website));}
  if ("intro" in body) {add("intro", optionalText(body.intro, "intro", 2000));}
  if ("representativeName" in body) {add("representative_name", optionalText(body.representativeName, "representativeName", 80));}
  if ("legalName" in body) {add("legal_name", legalNameOf(body.legalName));}
  const update = (list: Array<[string, unknown]>) => query(ctx.deps.query,
    `UPDATE companies SET ${list.map(([column], i) => `${column} = $${i + 2}`).join(", ")} WHERE id = $1`,
    [String(mine.id), ...list.map(([, value]) => value)]);
  if (changes.length > 0) {
    try {
      await update(changes);
    } catch (error) {
      const rest = changes.filter(([column]) => column !== "legal_name");
      if (!isUndefinedColumn(error) || rest.length === changes.length) {throw error;}
      if (rest.length > 0) {await update(rest);}
    }
  }
  return data(200, companyJson(await loadMine(ctx)), ctx.rid);
};

const listInvites = async (ctx: Ctx): Promise<Response> => {
  const mine = await loadMine(ctx);
  const rows = await query(ctx.deps.query,
    "SELECT id, email, expires_at FROM company_invites WHERE company_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY expires_at ASC, id ASC",
    [String(mine.id), ctx.now.toISOString()]);
  return data(200, rows.rows.map(inviteJson), ctx.rid);
};

const resendInvite = async (ctx: Ctx, id: string): Promise<Response> => {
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

const deleteInvite = async (ctx: Ctx, id: string): Promise<Response> => {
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

const previewInvite = async (ctx: Ctx, token: string): Promise<Response> => {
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

const acceptInvite = async (ctx: Ctx, token: string): Promise<Response> => {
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

const removeMember = async (ctx: Ctx, userId: string): Promise<Response> => {
  const mine = await requireAdmin(ctx);
  const companyId = String(mine.id);
  await lockedCompany(ctx, companyId, async (q) => {
    // Again: a transfer that held the lock may have taken the caller's role.
    await requireAdmin(asQuery(ctx, q));
    const target = await one(q,
      "SELECT role FROM company_members WHERE company_id = $1 AND user_id = $2",
      [companyId, userId]);
    if (!target) {throw notFound();}
    if (String(target.role) === "ADMIN") {
      const admins = await one(q,
        "SELECT count(*) AS admins FROM company_members WHERE company_id = $1 AND role = 'ADMIN'",
        [companyId]);
      if (Number(admins?.admins ?? 0) <= 1) {throw new HttpError(409, "CONFLICT", "cannot remove the last admin");}
    }
    await query(q, "DELETE FROM company_members WHERE company_id = $1 AND user_id = $2", [companyId, userId]);
  });
  return noContent(ctx.rid);
};

const transferAdmin = async (ctx: Ctx, userId: string): Promise<Response> => {
  const body = await readObject(ctx.request);
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "role" || body.role !== "ADMIN") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "role" });
  }
  const mine = await requireAdmin(ctx);
  const companyId = String(mine.id);
  await lockedCompany(ctx, companyId, async (q) => {
    await requireAdmin(asQuery(ctx, q));
    const target = await one(q,
      "SELECT user_id, role FROM company_members WHERE company_id = $1 AND user_id = $2",
      [companyId, userId]);
    if (!target) {throw notFound();}
    if (String(target.role) !== "ADMIN") {await query(q, TRANSFER_ADMIN, [companyId, userId]);}
  });
  return noContent(ctx.rid);
};

const inviteToken = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw notFound();
  }
};

const inviteId = (raw: string): string => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {throw notFound();}
  return raw.toLowerCase();
};

export const dispatchCompanies = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (method === "POST" && path === "/api/v1/companies/verify") {return verifyBusiness(ctx);}
  if (method === "GET" && path === "/api/v1/companies/me") {return myCompany(ctx);}
  if (method === "PATCH" && path === "/api/v1/companies/me") {return patchCompany(ctx);}
  if (method === "GET" && path === "/api/v1/companies/me/members") {return listMembers(ctx);}
  if (method === "GET" && path === "/api/v1/companies/me/invites") {return listInvites(ctx);}
  if (method === "POST" && path === "/api/v1/companies/me/invites") {return invite(ctx);}
  const preview = path.match(/^\/api\/v1\/companies\/invites\/([^/]+)$/);
  if (method === "GET" && preview) {return previewInvite(ctx, inviteToken(preview[1]));}
  const accept = path.match(/^\/api\/v1\/companies\/invites\/([^/]+)\/accept$/);
  if (method === "POST" && accept) {return acceptInvite(ctx, inviteToken(accept[1]));}
  const resend = path.match(/^\/api\/v1\/companies\/me\/invites\/([^/]+)\/resend$/);
  if (method === "POST" && resend) {return resendInvite(ctx, inviteId(resend[1]));}
  const pending = path.match(/^\/api\/v1\/companies\/me\/invites\/([^/]+)$/);
  if (method === "DELETE" && pending) {return deleteInvite(ctx, inviteId(pending[1]));}
  const member = path.match(/^\/api\/v1\/companies\/me\/members\/([^/]+)$/);
  if (!member) {return null;}
  const userId = member[1];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    throw new HttpError(400, "VALIDATION_ERROR", "must be a UUID", { field: "userId" });
  }
  if (method === "DELETE") {return removeMember(ctx, userId.toLowerCase());}
  if (method === "PATCH") {return transferAdmin(ctx, userId.toLowerCase());}
  return null;
};
