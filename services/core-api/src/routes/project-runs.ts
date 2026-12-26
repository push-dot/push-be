import { parseTimeField, strictBody, strictObject } from "../body.ts";
import { one } from "../db.ts";
import { data, fieldError, hashJson, requireUuid } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { failedUpdate, loadBlueprint, RUN_COLS, runDto, transition, runFor, approvalRequired, approvalStale, loadRun, conflict } from "./project-rows.ts";
import type { Row } from "./project-rows.ts";

const EXECUTABLES = new Map([["CODEX", "codex"], ["CLAUDE_CODE", "claude"], ["GROK_BUILD", "grok"]]);

/** `ProjectStore.update_run`: every mutable column, guarded by revision. */
const saveRun = async (ctx: Ctx, run: Row, expected: number): Promise<Row> => {
  const now = ts(ctx.now);
  const updated = await one(ctx.deps.query,
    "UPDATE cli_runs SET revision = revision + 1, state = $3, launch_status = $4, approval_id = $5, device_id = $6, detected_version = $7, started_at = $8, finished_at = $9, failure_reason = $10, exit_code = $11, commit_sha = $12, stdout_hash = $13, stderr_hash = $14, updated_at = $15 WHERE id = $1 AND user_id = $2 AND revision = $16 RETURNING id",
    [run.id, ctx.user.id, run.state, run.launch_status, run.approval_id ?? null, run.device_id ?? null, run.detected_version ?? null,
      (run.started_at === null || run.started_at === undefined) ? null : ts(run.started_at), (run.finished_at === null || run.finished_at === undefined) ? null : ts(run.finished_at), run.failure_reason ?? null,
      run.exit_code ?? null, run.commit_sha ?? null, run.stdout_hash ?? null, run.stderr_hash ?? null, now, expected]);
  if (!updated) {await failedUpdate(ctx, "cli_runs", String(run.id));}
  return { ...run, revision: expected + 1, updated_at: now };
};

const processInfo = (value: unknown): { pid: number; startedAt: string } | null => {
  if (value === undefined || value === null) {return null;}
  const { values } = strictObject(value, { pid: { kind: "int", required: true }, startedAt: { kind: "str", required: true } });
  return { pid: Number(values.pid), startedAt: parseTimeField(values.startedAt, "process.startedAt") };
};

export const listRuns = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const page = pageOf(ctx.url);
  await loadBlueprint(ctx, id);
  return listPage(ctx.deps.query, ctx.rid, RUN_COLS, "cli_runs", ["user_id = $1", "project_id = $2"], [ctx.user.id, id], page, runDto);
};

export const createRun = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const projectId = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    provider: { kind: "str", required: true },
    workingDirectory: { kind: "str", required: true },
    prompt: { kind: "str", required: true },
  });
  const provider = String(values.provider);
  const path = String(values.workingDirectory);
  const prompt = String(values.prompt);
  const executable = EXECUTABLES.get(provider);
  if (executable === undefined) {throw fieldError("provider", "unsupported provider");}
  if (!path.startsWith("/")) {throw fieldError("workingDirectory", "absolute path required");}
  // A full path names the user of the computer; the folder name is enough to recognise the run.
  const dir = path.split("/").filter(Boolean).at(-1) ?? "/";
  if (!prompt) {throw fieldError("prompt", "required");}
  const bp = await loadBlueprint(ctx, projectId);
  if (bp.state !== "SELECTED" && bp.state !== "IN_PROGRESS") {throw transition("blueprint must be selected before creating a run");}
  const now = ts(ctx.now);
  const run = {
    id: ctx.rowId ?? crypto.randomUUID(), revision: 1, project_id: projectId, application_id: bp.application_id, provider,
    working_directory: dir, executable, arguments: [], prompt,
    payload_hash: await hashJson({ provider, workingDirectory: dir, executable, arguments: [], prompt }),
    state: "APPROVAL_REQUIRED", launch_status: "NOT_CLAIMED", created_at: now, updated_at: now,
  };
  const done = await one(ctx.deps.query,
    `WITH ok AS (SELECT 1 FROM project_blueprints WHERE id = $3 AND user_id = $2 AND ($12 = false OR (state = 'SELECTED' AND revision = $11))),
     run AS (INSERT INTO cli_runs (${RUN_COLS}) SELECT $1,$2,1,$3,$4,$5,$6,$7,'[]'::jsonb,$8,$9,'APPROVAL_REQUIRED','NOT_CLAIMED',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,$10,$10 FROM ok RETURNING id),
     bp AS (UPDATE project_blueprints SET revision = revision + 1, state = 'IN_PROGRESS', updated_at = $10
       FROM run WHERE project_blueprints.id = $3 AND project_blueprints.user_id = $2 AND project_blueprints.state = 'SELECTED' AND project_blueprints.revision = $11 RETURNING project_blueprints.id)
     SELECT (SELECT count(*) FROM run)::int AS runs, (SELECT count(*) FROM bp)::int AS moved`,
    [run.id, ctx.user.id, projectId, bp.application_id, provider, dir, executable, prompt, run.payload_hash, now, Number(bp.revision), bp.state === "SELECTED"]);
  // Python runs insert and move in one transaction; the guard keeps a lost race from leaving a run behind.
  if (Number(done?.runs) !== 1 || (bp.state === "SELECTED" && Number(done?.moved) !== 1)) {await failedUpdate(ctx, "project_blueprints", projectId);}
  return data(201, runDto(run), ctx.rid);
};

export const startRun = async (ctx: Ctx, projectRaw: string, runRaw: string): Promise<Response> => {
  const projectId = requireUuid(projectRaw, "id");
  const runId = requireUuid(runRaw, "runId");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    approvalId: { kind: "uuid", required: true },
    detectedVersion: { kind: "str", required: true },
    deviceId: { kind: "str", required: true },
  });
  if (!values.deviceId) {throw fieldError("deviceId", "required");}
  if (!values.detectedVersion) {throw fieldError("detectedVersion", "required");}
  const expected = Number(values.expectedRevision);
  const approvalId = String(values.approvalId);
  const run = await runFor(ctx, projectId, runId, expected);
  if (run.state !== "APPROVAL_REQUIRED") {throw transition("run cannot start from " + run.state);}
  const approval = await one(ctx.deps.query,
    "SELECT revision, kind, application_id, target_id, target_revision, payload_hash, status, expires_at FROM approvals WHERE id = $1 AND user_id = $2",
    [approvalId, ctx.user.id]);
  if (!approval) {throw approvalRequired("approval not found");}
  if (approval.kind !== "CLI_EXECUTE" || String(approval.application_id) !== String(run.application_id) || String(approval.target_id) !== runId) {
    throw approvalRequired("approval does not cover this target");
  }
  if ((approval.expires_at !== null && approval.expires_at !== undefined) && ctx.now.getTime() > Date.parse(String(ts(approval.expires_at)))) {throw approvalRequired("approval expired");}
  if (approval.status !== "APPROVED") {throw approvalRequired("approval is not approved");}
  if (run.payload_hash && approval.payload_hash !== run.payload_hash) {throw approvalStale("approved content has changed");}
  if ((approval.target_revision !== null && approval.target_revision !== undefined) && Number(approval.target_revision) !== Number(run.revision)) {
    throw approvalStale("approval was issued for a different run revision");
  }
  const now = ts(ctx.now);
  const done = await one(ctx.deps.query,
    `WITH ap AS (UPDATE approvals SET revision = revision + 1, status = 'CONSUMED', consumed_at = $3, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND revision = $4
         AND EXISTS (SELECT 1 FROM cli_runs WHERE id = $5 AND user_id = $2 AND revision = $6 FOR NO KEY UPDATE) RETURNING id),
     run AS (UPDATE cli_runs SET revision = revision + 1, state = 'RUNNING', approval_id = ap.id, device_id = $7, detected_version = $8, started_at = $3, updated_at = $3
       FROM ap WHERE cli_runs.id = $5 AND cli_runs.user_id = $2 AND cli_runs.revision = $6 RETURNING cli_runs.id)
     SELECT id FROM run`,
    [approvalId, ctx.user.id, now, Number(approval.revision), runId, expected, values.deviceId, values.detectedVersion]);
  if (!done) {
    const latest = await loadRun(ctx, projectId, runId);
    if (latest && Number(latest.revision) !== expected) {throw conflict(latest.revision);}
    await failedUpdate(ctx, "approvals", approvalId);
  }
  return data(200, runDto({
    ...run, revision: expected + 1, state: "RUNNING", approval_id: approvalId, device_id: values.deviceId,
    detected_version: values.detectedVersion, started_at: now, updated_at: now,
  }), ctx.rid);
};

const LAUNCH_NEXT = new Map([["NOT_CLAIMED", ["CLAIMED"]], ["CLAIMED", ["STARTED", "UNKNOWN"]], ["STARTED", ["UNKNOWN"]]]);

export const reportLaunch = async (ctx: Ctx, projectRaw: string, runRaw: string): Promise<Response> => {
  const projectId = requireUuid(projectRaw, "id");
  const runId = requireUuid(runRaw, "runId");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    deviceId: { kind: "str", required: true },
    payloadHash: { kind: "str", required: true },
    launchStatus: { kind: "str", required: true },
    process: { kind: "any", nullable: true },
  });
  const process = processInfo(values.process);
  const status = String(values.launchStatus);
  if (!["CLAIMED", "STARTED", "UNKNOWN"].includes(status)) {throw fieldError("launchStatus", "must be CLAIMED, STARTED or UNKNOWN");}
  const expected = Number(values.expectedRevision);
  const run = await runFor(ctx, projectId, runId, expected);
  if (run.state !== "RUNNING") {throw transition("run is not running");}
  if ((run.device_id === null || run.device_id === undefined) || run.device_id !== values.deviceId) {throw transition("run is bound to a different device");}
  if (values.payloadHash !== run.payload_hash) {throw approvalStale("payload hash does not match the approved run");}
  if (status === "STARTED" && process === null) {throw fieldError("process", "process info required for STARTED");}
  const from = String(run.launch_status);
  if (from !== status && !(LAUNCH_NEXT.get(from) ?? []).includes(status)) {
    throw transition(`launchStatus cannot move from ${from} to ${status}`);
  }
  return data(200, runDto(await saveRun(ctx, { ...run, launch_status: status }, expected)), ctx.rid);
};

export const recoverRun = async (ctx: Ctx, projectRaw: string, runRaw: string): Promise<Response> => {
  const projectId = requireUuid(projectRaw, "id");
  const runId = requireUuid(runRaw, "runId");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    deviceId: { kind: "str", required: true },
    decision: { kind: "str", required: true },
    process: { kind: "any", nullable: true },
    failureReason: { kind: "str", nullable: true },
  });
  const process = processInfo(values.process);
  const decision = String(values.decision);
  if (decision !== "REATTACH" && decision !== "MARK_FAILED") {throw fieldError("decision", "must be REATTACH or MARK_FAILED");}
  const expected = Number(values.expectedRevision);
  const run = await runFor(ctx, projectId, runId, expected);
  if (run.launch_status !== "UNKNOWN") {throw transition("recover is only allowed from UNKNOWN launch status");}
  if ((run.device_id === null || run.device_id === undefined) || run.device_id !== values.deviceId) {throw transition("run is bound to a different device");}
  const next = { ...run };
  if (decision === "REATTACH") {
    if (process === null || process.pid <= 0) {throw fieldError("process", "process info required for REATTACH");}
    next.launch_status = "STARTED";
  } else {
    if (!values.failureReason) {throw fieldError("failureReason", "required for MARK_FAILED");}
    Object.assign(next, { launch_status: "FINISHED", state: "FAILED", failure_reason: values.failureReason, finished_at: ts(ctx.now) });
  }
  return data(200, runDto(await saveRun(ctx, next, expected)), ctx.rid);
};

export const reportResult = async (ctx: Ctx, projectRaw: string, runRaw: string): Promise<Response> => {
  const projectId = requireUuid(projectRaw, "id");
  const runId = requireUuid(runRaw, "runId");
  const { values } = await strictBody(ctx.request, {
    expectedRevision: { kind: "int", required: true },
    exitCode: { kind: "int", required: true },
    commitSha: { kind: "str", nullable: true },
    stdoutHash: { kind: "str", required: true },
    stderrHash: { kind: "str", required: true },
  });
  const expected = Number(values.expectedRevision);
  const run = await runFor(ctx, projectId, runId, expected);
  if (run.state !== "RUNNING" || run.launch_status !== "STARTED") {throw transition("result requires a RUNNING run with STARTED launch status");}
  const exitCode = Number(values.exitCode);
  const next: typeof run = {
    ...run, launch_status: "FINISHED", exit_code: exitCode, commit_sha: values.commitSha ?? null,
    stdout_hash: values.stdoutHash, stderr_hash: values.stderrHash, finished_at: ts(ctx.now),
    state: exitCode === 0 ? "VERIFYING" : "FAILED",
  };
  if (exitCode !== 0) {next.failure_reason = `exit code ${exitCode}`;}
  return data(200, runDto(await saveRun(ctx, next, expected)), ctx.rid);
};
