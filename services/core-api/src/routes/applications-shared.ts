import { isUndefinedColumn, one } from "../db.ts";
import { HttpError } from "../http.ts";
import { ts } from "../page.ts";
import type { JsonObject } from "../json.ts";
import type { Ctx } from "../types.ts";
import { openableUrl, sentToCompany } from "./recruiting-shared.ts";

export const TERMINAL = new Set(["ACCEPTED", "REJECTED", "WITHDRAWN"]);

export const APP_COLS = "id, user_id, revision, job_id, company, title, stage, notes, applied_at, next_action_at, imported, created_at, updated_at";
export const APP_SELECT = APP_COLS + `, ${sentToCompany("applications")} AS sent_to_company` + ", (SELECT g.fit_score FROM gap_analyses g WHERE g.application_id = applications.id ORDER BY g.created_at DESC, g.id DESC LIMIT 1) AS fit_score, to_jsonb(applications) -> 'stage_entered_at' AS stage_entered_at, (SELECT j.source_posting_id FROM jobs j WHERE j.id = applications.job_id) AS posting_id, (SELECT j.source_url FROM jobs j WHERE j.id = applications.job_id) AS source_url, company_consent_version, company_consented_at";
export const EVENT_COLS = "id, user_id, application_id, type, payload, created_at";

export type Row = NonNullable<Awaited<ReturnType<typeof one>>>;
export const afterApplied = (stage: string): boolean => stage === "SCREENING" || stage === "INTERVIEW" || stage === "OFFER";

export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
export const conflict = (current: unknown): HttpError => new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current) });
export const transition = (message: string): HttpError => new HttpError(409, "INVALID_TRANSITION", message);

export const uuids = (value: unknown): Array<string> => (Array.isArray(value) ? value.map(String) : []);

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

type StageEnteredAt = { [stage: string]: string };

export const stageEnteredAt = (row: Row) => {
  let raw = row.stage_entered_at;
  if (typeof raw === "string" && raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      raw = isJsonObject(parsed) ? parsed : null;
    } catch { raw = null; }
  }
  const out: StageEnteredAt = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      const at = ts(value);
      if (at) {out[key] = at;}
    }
  }
  if (Object.keys(out).length) {return out;}
  const at = ts(row.created_at);
  return at ? { [String(row.stage)]: at } : {};
};

export const appDto = (row: Row) => {
  const head = {
    id: String(row.id),
    revision: Number(row.revision),
    jobId: String(row.job_id),
    postingId: row.posting_id ? String(row.posting_id) : null,
    sourceUrl: openableUrl(row.source_url),
    company: String(row.company),
    title: String(row.title),
    stage: String(row.stage),
    notes: String(row.notes ?? ""),
    appliedAt: ts(row.applied_at),
    nextActionAt: ts(row.next_action_at),
    imported: Boolean(row.imported),
    sentToCompany: Boolean(row.sent_to_company),
  };
  const dates = { createdAt: ts(row.created_at), updatedAt: ts(row.updated_at), stageEnteredAt: stageEnteredAt(row) };
  const tail = row.company_consent_version
    ? { ...dates, companyConsent: { version: String(row.company_consent_version), agreedAt: ts(row.company_consented_at) } }
    : dates;
  if (row.fit_score === null || row.fit_score === undefined) {return { ...head, ...tail };}
  return { ...head, fitScore: Number(row.fit_score), ...tail };
};

export const oneLoose = async (ctx: Ctx, sql: string, fallback: string, params: Array<unknown>): Promise<Row | null> => {
  try {
    return await one(ctx.deps.query, sql, params);
  } catch (error) {
    if (!isUndefinedColumn(error)) {throw error;}
    return await one(ctx.deps.query, fallback, params);
  }
};

export const eventDto = (row: Row) => ({
  id: String(row.id),
  applicationId: String(row.application_id),
  type: String(row.type),
  payload: row.payload ?? {},
  createdAt: ts(row.created_at),
});


export const loadApp = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${APP_SELECT} FROM applications WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

export const failedUpdate = async (ctx: Ctx, table: string, id: string): Promise<never> => {
  const current = await one(ctx.deps.query, `SELECT revision FROM ${table} WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!current) {throw notFound();}
  throw conflict(current.revision);
};
