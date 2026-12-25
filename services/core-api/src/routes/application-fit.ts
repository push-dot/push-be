import { isMissingRelation, one } from "../db.ts";
import type { Ctx } from "../types.ts";
import type { Row } from "./applications-shared.ts";

const FIT_PARTS = ["techStack", "experienceLink", "careerLevel", "keyword", "domain"] as const;
const FIT_WEIGHTS = [35, 30, 15, 10, 10];

const fitPoint = (value: unknown): number => {
  const n = typeof value === "number" ? value : Number(value);
  const clamped = Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : 0;
  return Math.round(clamped * 10) / 10;
};

const fitParts = (value: unknown): Record<string, number> => {
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch { parsed = {}; }
  }
  const raw = new Map(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.entries(parsed) : []);
  return Object.fromEntries(FIT_PARTS.map((key) => [key, fitPoint(raw.get(key) ?? 0)]));
};

const fitOf = (row: Row) => {
  const parts = fitParts(row.parts);
  const scored = FIT_PARTS.map((key, index) => ({ point: parts[key], index, weight: FIT_WEIGHTS[index] }));
  const gap = scored.reduce((best, item) => item.point < best.point || (item.point === best.point && item.index < best.index) ? item : best);
  const stored = fitPoint(row.fit_score);
  const reachable = Math.min(10, Math.max(0, Math.round((stored + (10 - gap.point) * gap.weight / 100) * 10) / 10));
  const plan = String(row.plan ?? "").trim();
  return {
    fitScore: stored,
    parts,
    topGap: (row.top_gap === null || row.top_gap === undefined) ? "" : String(row.top_gap),
    plan: plan || "FREE",
    reachable,
    documentId: String(row.document_id),
    documentTitle: (row.document_title === null || row.document_title === undefined) || row.document_title === "" ? null : String(row.document_title),
  };
};

export const loadFit = async (ctx: Ctx, id: string): Promise<Row | null> => {
  const linked = `SELECT c.fit_score, c.parts, c.top_gap, c.plan, c.document_id, d.title AS document_title
    FROM applications a
    JOIN jobs j ON j.id = a.job_id
    JOIN posting_fit_cache c ON c.posting_id = j.source_posting_id AND c.user_id = $2::uuid
    JOIN documents d ON d.id = c.document_id AND d.application_id = a.id
    WHERE a.id = $1::uuid AND a.user_id = $2::uuid
    ORDER BY c.created_at DESC
    LIMIT 1`;
  const fallback = `SELECT c.fit_score, c.parts, c.top_gap, c.plan, c.document_id, d.title AS document_title
    FROM applications a
    JOIN jobs j ON j.id = a.job_id
    JOIN posting_fit_cache c ON c.posting_id = j.source_posting_id AND c.user_id = $2::uuid
    LEFT JOIN documents d ON d.id = c.document_id
    WHERE a.id = $1::uuid AND a.user_id = $2::uuid AND j.source_posting_id IS NOT NULL
    ORDER BY c.created_at DESC
    LIMIT 1`;
  try {
    const row = await one(ctx.deps.query, linked, [id, ctx.user.id])
      ?? await one(ctx.deps.query, fallback, [id, ctx.user.id]);
    return row ? fitOf(row) : null;
  } catch (error) {
    if (!isMissingRelation(error)) {throw error;}
    return null;
  }
};
