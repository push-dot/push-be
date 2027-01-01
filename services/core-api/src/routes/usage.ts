import { query } from "../db.ts";
import type { Row } from "../db.ts";
import { HttpError, data, fieldError } from "../http.ts";
import { pageOf, pageResult, ts } from "../page.ts";
import { pageBody } from "../http.ts";
import type { Ctx } from "../types.ts";

const MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000;
const CSV_ROW_CAP = 50_000;
const CSV_READ_CAP = CSV_ROW_CAP + 1;
/** The name all usage on the key Push provides goes out with. Its real model and provider never leave the server. */
const PUSH = "Push";
/** Paid with the key Push provides. A Code run on the user's own key is stored with managed = true too, because its server time counts toward the plan's limit. */
const ON_PUSH_KEY = "(managed AND NOT (source = 'code_run' AND provider IN ('ANTHROPIC', 'OPENAI')))";

// One statement per bucket size, so the bucket expression is never built from request input.
// Day and week take the caller's tz as $2; month is the UTC billing period and takes from/to as $2/$3.
const SUMMARY_DAY = `WITH usage AS (
    SELECT date_trunc('day', created_at AT TIME ZONE $2) AS bucket, ${ON_PUSH_KEY} AS managed, CASE WHEN ${ON_PUSH_KEY} THEN '${PUSH}' ELSE model END AS model,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           COALESCE(SUM(cost_micro_credits) FILTER (WHERE status = 'SETTLED'), 0) AS settled
    FROM ai_usage
    WHERE user_id = $1 AND created_at >= $3 AND created_at <= $4
    GROUP BY 1, 2, 3
  ), write_off AS (
    SELECT date_trunc('day', created_at AT TIME ZONE $2) AS bucket, SUM(amount_micro_credits) AS amount
    FROM billing_ledger
    WHERE user_id = $1 AND type = 'WRITE_OFF' AND created_at >= $3 AND created_at <= $4
    GROUP BY 1
  )
  SELECT usage.bucket, usage.model, usage.managed, usage.input_tokens, usage.output_tokens, usage.settled,
         COALESCE(write_off.amount, 0) AS write_off
  FROM usage
  LEFT JOIN write_off ON write_off.bucket = usage.bucket
  ORDER BY usage.bucket, usage.managed, usage.model
  LIMIT $5`;

const SUMMARY_WEEK = `WITH usage AS (
    SELECT date_trunc('week', created_at AT TIME ZONE $2) AS bucket, ${ON_PUSH_KEY} AS managed, CASE WHEN ${ON_PUSH_KEY} THEN '${PUSH}' ELSE model END AS model,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           COALESCE(SUM(cost_micro_credits) FILTER (WHERE status = 'SETTLED'), 0) AS settled
    FROM ai_usage
    WHERE user_id = $1 AND created_at >= $3 AND created_at <= $4
    GROUP BY 1, 2, 3
  ), write_off AS (
    SELECT date_trunc('week', created_at AT TIME ZONE $2) AS bucket, SUM(amount_micro_credits) AS amount
    FROM billing_ledger
    WHERE user_id = $1 AND type = 'WRITE_OFF' AND created_at >= $3 AND created_at <= $4
    GROUP BY 1
  )
  SELECT usage.bucket, usage.model, usage.managed, usage.input_tokens, usage.output_tokens, usage.settled,
         COALESCE(write_off.amount, 0) AS write_off
  FROM usage
  LEFT JOIN write_off ON write_off.bucket = usage.bucket
  ORDER BY usage.bucket, usage.managed, usage.model
  LIMIT $5`;

const SUMMARY_MONTH = `WITH usage AS (
    SELECT date_trunc('month', created_at AT TIME ZONE 'UTC') AS bucket, ${ON_PUSH_KEY} AS managed, CASE WHEN ${ON_PUSH_KEY} THEN '${PUSH}' ELSE model END AS model,
           SUM(input_tokens) AS input_tokens,
           SUM(output_tokens) AS output_tokens,
           COALESCE(SUM(cost_micro_credits) FILTER (WHERE status = 'SETTLED'), 0) AS settled
    FROM ai_usage
    WHERE user_id = $1 AND created_at >= $2 AND created_at <= $3
    GROUP BY 1, 2, 3
  ), write_off AS (
    SELECT date_trunc('month', created_at AT TIME ZONE 'UTC') AS bucket, SUM(amount_micro_credits) AS amount
    FROM billing_ledger
    WHERE user_id = $1 AND type = 'WRITE_OFF' AND created_at >= $2 AND created_at <= $3
    GROUP BY 1
  )
  SELECT usage.bucket, usage.model, usage.managed, usage.input_tokens, usage.output_tokens, usage.settled,
         COALESCE(write_off.amount, 0) AS write_off
  FROM usage
  LEFT JOIN write_off ON write_off.bucket = usage.bucket
  ORDER BY usage.bucket, usage.managed, usage.model
  LIMIT $4`;

type ModelUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  settledMicroCredits: number;
  managed: boolean;
};

type BucketUsage = {
  start: string;
  models: Array<ModelUsage>;
  settledMicroCredits: number;
  writeOffMicroCredits: number;
  totalMicroCredits: number;
};

/** Spreadsheet formula prefixes and control characters that must not start a CSV cell. */
export const csvCell = (value: unknown): string => {
  let text = String(value);
  if (/^[=+@\t\r-]/.test(text)) {text = "'" + text;}
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

const isManaged = (row: Row): boolean => row.managed === true || row.managed === "t";

const bucketRows = (rows: Array<Row>): Array<BucketUsage> => {
  const buckets = new Map<string, BucketUsage>();
  for (const row of rows) {
    const start = ts(row.bucket) ?? String(row.bucket);
    let bucket = buckets.get(start);
    if (!bucket) {
      const writeOff = Number(row.write_off ?? 0);
      bucket = { start, models: [], settledMicroCredits: 0, writeOffMicroCredits: writeOff, totalMicroCredits: 0 };
      buckets.set(start, bucket);
    }
    const settled = Number(row.settled ?? 0);
    bucket.models.push({
      model: String(row.model),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      settledMicroCredits: settled,
      managed: isManaged(row),
    });
    bucket.settledMicroCredits += settled;
  }
  for (const bucket of buckets.values()) {
    bucket.totalMicroCredits = Math.max(0, bucket.settledMicroCredits - bucket.writeOffMicroCredits);
  }
  return [...buckets.values()];
};

const csvSummary = (rows: Array<Row>, rid: string): Response => {
  const truncated = rows.length > CSV_ROW_CAP;
  const lines = ["bucket,model,input_tokens,output_tokens,settled_micro_credits,managed"];
  for (const row of rows.slice(0, CSV_ROW_CAP)) {
    lines.push([
      ts(row.bucket) ?? "",
      row.model,
      Number(row.input_tokens ?? 0),
      Number(row.output_tokens ?? 0),
      Number(row.settled ?? 0),
      isManaged(row),
    ].map(csvCell).join(","));
  }
  if (truncated) {lines.push(`# truncated at ${CSV_ROW_CAP} rows`);}
  const headers = new Headers({
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": 'attachment; filename="usage.csv"',
    "x-request-id": rid,
  });
  if (truncated) {headers.set("x-truncated", "true");}
  return new Response(lines.join("\n") + "\n", { status: 200, headers });
};

export async function usageSummary(ctx: Ctx): Promise<Response> {
  const fromRaw = ctx.url.searchParams.get("from");
  const toRaw = ctx.url.searchParams.get("to");
  if (!fromRaw) {throw fieldError("from", "from and to are required");}
  if (!toRaw) {throw fieldError("to", "from and to are required");}
  const fromMs = Date.parse(fromRaw);
  if (Number.isNaN(fromMs)) {throw fieldError("from", "must be RFC3339");}
  const toMs = Date.parse(toRaw);
  if (Number.isNaN(toMs)) {throw fieldError("to", "must be RFC3339");}
  if (toMs <= fromMs) {throw fieldError("to", "must be after from");}
  if (toMs - fromMs > MAX_RANGE_MS) {throw fieldError("to", "range must be at most 366 days");}

  const bucket = ctx.url.searchParams.get("bucket") ?? "month";
  if (bucket !== "day" && bucket !== "week" && bucket !== "month") {
    throw fieldError("bucket", "must be day, week or month");
  }
  const tz = ctx.url.searchParams.get("tz") ?? "Asia/Seoul";
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
  } catch {
    throw fieldError("tz", "must be an IANA time zone");
  }
  const format = ctx.url.searchParams.get("format") ?? "json";
  if (format !== "json" && format !== "csv") {throw fieldError("format", "must be json or csv");}

  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const limit = format === "csv" ? CSV_READ_CAP : null;
  const sql = bucket === "day" ? SUMMARY_DAY : bucket === "week" ? SUMMARY_WEEK : SUMMARY_MONTH;
  const params = bucket === "month" ? [ctx.user.id, from, to, limit] : [ctx.user.id, tz, from, to, limit];
  const rows = await query(ctx.deps.query, sql, params);
  if (format === "csv") {return csvSummary(rows.rows, ctx.rid);}
  return data(200, { buckets: bucketRows(rows.rows) }, ctx.rid);
}

export async function listUsage(ctx: Ctx): Promise<Response> {
  const page = pageOf(ctx.url);
  const params: Array<unknown> = [ctx.user.id];
  let sql = `SELECT id, operation_id, provider, model, ${ON_PUSH_KEY} AS managed, input_tokens, output_tokens, cost_micro_credits, status, created_at FROM ai_usage WHERE user_id = $1`;
  for (const name of ["from", "to"] as const) {
    const raw = ctx.url.searchParams.get(name);
    if (!raw) {continue;}
    if (Number.isNaN(Date.parse(raw))) {throw new HttpError(400, "VALIDATION_ERROR", "must be RFC3339", { field: name });}
    params.push(raw);
    sql += name === "from" ? ` AND created_at >= $${params.length}` : ` AND created_at <= $${params.length}`;
  }
  if (page.cursor) {
    params.push(page.cursor.createdAt, page.cursor.id);
    sql += ` AND (created_at, id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(page.limit + 1);
  sql += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const rows = await query(ctx.deps.query, sql, params);
  const mapped = rows.rows.map((row) => ({
    item: {
      id: String(row.id),
      operationId: (row.operation_id === null || row.operation_id === undefined) ? null : String(row.operation_id),
      provider: isManaged(row) ? PUSH : String(row.provider),
      model: isManaged(row) ? PUSH : String(row.model),
      managed: isManaged(row),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      costMicroCredits: Number(row.cost_micro_credits),
      status: String(row.status),
      createdAt: ts(row.created_at),
    },
    createdAt: row.created_at,
    id: String(row.id),
  }));
  const paged = pageResult(mapped, page.limit, (row) => ({ createdAt: row.createdAt, id: row.id }));
  return pageBody(paged.items.map((row) => row.item), paged.nextCursor, paged.hasMore, ctx.rid);
}
