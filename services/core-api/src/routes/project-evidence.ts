import { strictBody, strictObject } from "../body.ts";
import { query } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { list, loadBlueprint, loadRun, transition, PEV_COLS, evidenceDto } from "./project-rows.ts";

const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
};

export const createProjectEvidence = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const projectId = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    runId: { kind: "uuid", required: true },
    commitUrl: { kind: "str", required: true },
    testCommand: { kind: "str", required: true },
    testOutput: { kind: "str", required: true },
    exitCode: { kind: "int", required: true },
    metrics: { kind: "any" },
    summary: { kind: "str", required: true },
  });
  if (values.metrics !== undefined && !Array.isArray(values.metrics)) {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");}
  const metrics = list(values.metrics).map((m) => {
    const parsed = strictObject(m, { name: { kind: "str", required: true }, value: { kind: "num", required: true }, unit: { kind: "str", required: true } }).values;
    return { name: String(parsed.name), value: Number(parsed.value), unit: String(parsed.unit) };
  });
  const commitUrl = String(values.commitUrl);
  if (!httpUrl(commitUrl)) {throw fieldError("commitUrl", "must be an http(s) URL");}
  await loadBlueprint(ctx, projectId);
  const runId = String(values.runId);
  const run = await loadRun(ctx, projectId, runId);
  if (!run) {throw fieldError("runId", "run not found");}
  if (run.state !== "VERIFYING" && run.state !== "VERIFIED") {throw transition("run must be VERIFYING before evidence is submitted");}
  const now = ts(ctx.now);
  const testResults = { testCommand: String(values.testCommand), testOutput: String(values.testOutput), exitCode: Number(values.exitCode) };
  const row = {
    id: ctx.rowId ?? crypto.randomUUID(), revision: 1, project_id: projectId, run_id: runId, commit_url: commitUrl, commit_sha: run.commit_sha ?? null,
    test_results: testResults, metrics, summary: String(values.summary), status: "PENDING", verification_method: "SELF_REPORTED",
    verified_at: null, career_evidence_id: null, created_at: now, updated_at: now,
  };
  await query(ctx.deps.query,
    `INSERT INTO project_evidence (${PEV_COLS}) VALUES ($1,$2,1,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,'PENDING','SELF_REPORTED',NULL,NULL,$10,$10)`,
    [row.id, ctx.user.id, projectId, runId, commitUrl, row.commit_sha, JSON.stringify(testResults), JSON.stringify(metrics), row.summary, now]);
  return data(201, evidenceDto(row), ctx.rid);
};

export const listProjectEvidence = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadBlueprint(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, PEV_COLS, "project_evidence", ["user_id = $1", "project_id = $2"], [ctx.user.id, id], page, evidenceDto);
};
