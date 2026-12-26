import { outside } from "../outside.ts";
import { isMadeUpBusiness, keepsTestMail } from "../mail/test-mail.ts";
import { isUndefinedColumn, isUnique, one, query } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { HttpError, data } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { rowOf, legalNameOf, requireEmployer } from "./company-shared.ts";

const NOT_VERIFIED = "사업자 정보를 확인하지 못했어요. 개업 직후라면 1–2일 뒤 다시 시도해 주세요";

const fieldText = (body: JsonObject, key: string): string => {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: key });
  }
  return value.trim();
};

const businessError = (reason: "MISMATCH" | "SUSPENDED" | "CLOSED"): HttpError =>
  new HttpError(422, "BUSINESS_NOT_VERIFIED", NOT_VERIFIED, { reason });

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
  if (keepsTestMail(ctx.env) && isMadeUpBusiness(bNo)) {return;}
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

export const verifyBusiness = async (ctx: Ctx): Promise<Response> => {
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
