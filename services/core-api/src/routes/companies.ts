import { isUndefinedColumn, query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, codePoints, data } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";
import { planOf, usedOf, seatLimit, invalid, loadMine, requireAdmin, legalNameOf, notFound } from "./company-shared.ts";
import { verifyBusiness } from "./company-business.ts";
import { listMembers, removeMember, transferAdmin } from "./company-members.ts";
import { listInvites, invite, previewInvite, acceptInvite, resendInvite, deleteInvite } from "./company-invites.ts";

const IMAGE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const PROFILE_KEYS = new Set(["logoKey", "industry", "website", "intro", "representativeName", "legalName"]);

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

const myCompany = async (ctx: Ctx): Promise<Response> => data(200, companyJson(await loadMine(ctx)), ctx.rid);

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
