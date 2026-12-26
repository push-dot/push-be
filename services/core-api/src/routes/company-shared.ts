import { boundTransaction, lockOwner } from "../billing/credits.ts";
import { isLockTimeout, isUndefinedColumn, one } from "../db.ts";
import type { Query, Row } from "../db.ts";
import type { JsonObject } from "../json.ts";
import { HttpError, codePoints } from "../http.ts";
import type { Ctx } from "../types.ts";

const MINE = "SELECT c.id, c.b_no, c.name, c.plan, c.verified_at, m.role, (SELECT count(*) FROM company_members mm WHERE mm.company_id = c.id AND mm.role = 'MEMBER') AS member_count, (SELECT count(*) FROM company_invites i WHERE i.company_id = c.id AND i.accepted_at IS NULL AND i.expires_at > $2) AS invite_count FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1";
const MINE_PROFILE = "SELECT c.id, c.b_no, c.name, c.plan, c.verified_at, c.logo_key, c.industry, c.website, c.intro, c.representative_name, to_jsonb(c)->>'legal_name' AS legal_name, m.role, (SELECT count(*) FROM company_members mm WHERE mm.company_id = c.id AND mm.role = 'MEMBER') AS member_count, (SELECT count(*) FROM company_invites i WHERE i.company_id = c.id AND i.accepted_at IS NULL AND i.expires_at > $2) AS invite_count FROM company_members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = $1";
export const SEATS_USED = `(SELECT count(*) FROM company_members WHERE company_id = $2 AND role = 'MEMBER')
       + (SELECT count(*) FROM company_invites WHERE company_id = $2 AND accepted_at IS NULL AND expires_at > $6)`;

export const seatLimit = (plan: unknown): number => {
  if (plan === "PRO") {return 2;}
  if (plan === "ULTRA") {return 5;}
  return 0;
};

export const planOf = (value: unknown): "BASIC" | "PRO" | "ULTRA" | null => {
  if (value === "BASIC" || value === "PRO" || value === "ULTRA") {return value;}
  return null;
};

export const usedOf = (row: Row): number => Number(row.member_count ?? 0) + Number(row.invite_count ?? 0);

export const invalid = (field: string): HttpError => new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field });

export const legalNameOf = (value: unknown): string | null => {
  if (value === null) {return null;}
  if (typeof value !== "string") {throw invalid("legalName");}
  const text = value.trim();
  if (text === "") {return null;}
  if (codePoints(text) > 120) {throw invalid("legalName");}
  return text;
};

export const requireEmployer = (ctx: Ctx): void => {
  if (ctx.user.accountType !== "EMPLOYER") {throw new HttpError(403, "FORBIDDEN", "employer account required");}
};

export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");

export const rowOf = (body: unknown): JsonObject | null => {
  if (!body || typeof body !== "object" || !("data" in body)) {return null;}
  const list: unknown = body.data;
  if (!Array.isArray(list) || list.length === 0) {return null;}
  const row: unknown = list[0];
  if (!row || typeof row !== "object" || Array.isArray(row)) {return null;}
  return Object.fromEntries(Object.entries(row));
};

export const loadMine = async (ctx: Ctx): Promise<Row> => {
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

export const requireAdmin = async (ctx: Ctx): Promise<Row> => {
  const row = await loadMine(ctx);
  if (String(row.role) !== "ADMIN") {throw new HttpError(403, "FORBIDDEN", "admin required");}
  return row;
};

// As stop does it: the worker or the dispatcher then returns the hold, and the status trigger ends the stream.
// CANCEL_OWN_JOBS: the jobs that answer the person. Ingest and notify go on: a restored account needs its files searchable.
export const CANCEL_OWN_JOBS = "UPDATE ai_jobs SET status = 'CANCELLED', updated_at = $2 WHERE user_id = $1 AND status IN ('QUEUED', 'RETRY', 'RUNNING') AND type IN ('chat', 'employer_ai', 'document', 'fit')";

export const CANCEL_JOBS_IN_COMPANY = "UPDATE ai_jobs SET status = 'CANCELLED', updated_at = $3 WHERE user_id = $2 AND status IN ('QUEUED', 'RETRY', 'RUNNING') AND conversation_id IN (SELECT id FROM conversations WHERE company_id = $1)";

/** Writes that rest on who is in the company take its row first, one at a time, and read under that lock. */
export const lockedCompany = async <T>(ctx: Ctx, companyId: string, work: (q: Query) => Promise<T>): Promise<T> => {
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

export const asQuery = (ctx: Ctx, q: Query): Ctx => ({ ...ctx, deps: { ...ctx.deps, query: q } });
