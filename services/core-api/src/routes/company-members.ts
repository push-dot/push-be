import { one, query } from "../db.ts";
import { HttpError, data, noContent } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { loadMine, requireAdmin, lockedCompany, asQuery, notFound, CANCEL_JOBS_IN_COMPANY } from "./company-shared.ts";

const TRANSFER_ADMIN = "UPDATE company_members SET role = CASE WHEN user_id = $2 THEN 'ADMIN' ELSE 'MEMBER' END WHERE company_id = $1 AND (user_id = $2 OR role = 'ADMIN')";

export const listMembers = async (ctx: Ctx): Promise<Response> => {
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

export const removeMember = async (ctx: Ctx, userId: string): Promise<Response> => {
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
    await query(q, CANCEL_JOBS_IN_COMPANY, [companyId, userId, ctx.now.toISOString()]);
  });
  return noContent(ctx.rid);
};

export const transferAdmin = async (ctx: Ctx, userId: string): Promise<Response> => {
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
