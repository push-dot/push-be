import { github } from "../outside.ts";
import { requireAgentConsent } from "../agent-consent.ts";
import { parseTimeField, strictBody, strictObject } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, fieldError, hashJson, parseUuid, requireUuid, sha256Hex } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import { deleteRunSecret, putRunSecret, RUN_SECRET } from "../github-secrets.ts";
import { issueRunKey, revokeRunKey } from "../openrouter-keys.ts";
import { availableThisMonth, releaseRunCredits, reserveRunCredits } from "../project-run-credits.ts";
import { initialFiles, tasksMarkdown, WORKFLOW_FILE } from "../project-repo-files.ts";
import { installationToken } from "./github.ts";
import type { Ctx } from "../types.ts";

const BP_COLS = "id, user_id, revision, application_id, gap_analysis_id, title, skills, problem, solution, tasks, completion_criteria, metrics, estimated_effort, state, created_at, updated_at";
const RUN_COLS = "id, user_id, revision, project_id, application_id, provider, working_directory, executable, arguments, prompt, payload_hash, state, launch_status, approval_id, device_id, detected_version, started_at, finished_at, failure_reason, exit_code, commit_sha, stdout_hash, stderr_hash, created_at, updated_at";
const RUN_READ_COLS = RUN_COLS + ", runner, repo_full_name, workflow_run_id, run_url, pr_url, input_tokens, output_tokens, credit_used";
const PEV_COLS = "id, user_id, revision, project_id, run_id, commit_url, commit_sha, test_results, metrics, summary, status, verification_method, verified_at, career_evidence_id, created_at, updated_at";
const PEV_READ_COLS = PEV_COLS + ", run_url, artifact_id, artifact_sha256";
const GRAPH_BP_COLS = "id, user_id, revision, title, content, state, access_path, repo_id, repo_full_name, repo_visibility, repo_default_branch, repo_registered_at";
const EXECUTABLES = new Map([["CODEX", "codex"], ["CLAUDE_CODE", "claude"], ["GROK_BUILD", "grok"]]);
const ACTION_PROVIDERS = new Set(["PUSH", "ANTHROPIC", "OPENAI"]);

type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
const conflict = (current: unknown): HttpError => new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current) });
const transition = (message: string): HttpError => new HttpError(409, "INVALID_TRANSITION", message);
const approvalRequired = (message: string): HttpError => new HttpError(409, "APPROVAL_REQUIRED", message);
const approvalStale = (message: string): HttpError => new HttpError(409, "APPROVAL_STALE", message);

const list = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);
const obj = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {});
const str = (value: unknown): string | null => ((value === null || value === undefined) ? null : String(value));
const num = (value: unknown): number | null => ((value === null || value === undefined) ? null : Number(value));
const field = (o: Row, camel: string, snake: string) => String((camel in o ? o[camel] : o[snake]) ?? "");

const blueprintDto = (row: Row) => {
  const effort = obj(row.estimated_effort);
  return {
    id: String(row.id),
    revision: Number(row.revision),
    applicationId: String(row.application_id),
    gapAnalysisId: String(row.gap_analysis_id),
    title: String(row.title),
    skills: list(row.skills).map(String),
    problem: String(row.problem ?? ""),
    solution: String(row.solution ?? ""),
    tasks: list(row.tasks).map((t) => {
      const task = obj(t);
      return { id: String(task.id), title: String(task.title), description: String(task.description), acceptance: list(task.acceptance).map(String) };
    }),
    completionCriteria: list(row.completion_criteria).map(String),
    metrics: list(row.metrics).map((m) => {
      const metric = obj(m);
      return { name: String(metric.name), unit: String(metric.unit), measurement: String(metric.measurement), target: num(metric.target) };
    }),
    estimatedEffort: { minHours: Number(field(effort, "minHours", "min_hours") || 0), maxHours: Number(field(effort, "maxHours", "max_hours") || 0) },
    state: String(row.state),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  };
};

const runDto = (row: Row) => ({
  id: String(row.id),
  revision: Number(row.revision),
  projectId: String(row.project_id),
  applicationId: str(row.application_id),
  provider: String(row.provider),
  runner: String(row.runner ?? "DEVICE_CLI"),
  repoFullName: str(row.repo_full_name),
  workflowRunId: num(row.workflow_run_id),
  runUrl: str(row.run_url),
  prUrl: str(row.pr_url),
  workingDirectory: str(row.working_directory),
  executable: str(row.executable),
  arguments: list(row.arguments).map(String),
  prompt: String(row.prompt),
  payloadHash: String(row.payload_hash),
  state: String(row.state),
  launchStatus: String(row.launch_status),
  approvalId: str(row.approval_id),
  deviceId: str(row.device_id),
  detectedVersion: str(row.detected_version),
  startedAt: ts(row.started_at),
  finishedAt: ts(row.finished_at),
  failureReason: str(row.failure_reason),
  exitCode: num(row.exit_code),
  commitSha: str(row.commit_sha),
  stdoutHash: str(row.stdout_hash),
  stderrHash: str(row.stderr_hash),
  inputTokens: num(row.input_tokens),
  outputTokens: num(row.output_tokens),
  creditUsed: num(row.credit_used),
  createdAt: ts(row.created_at),
  updatedAt: ts(row.updated_at),
});

const evidenceDto = (row: Row) => {
  const results = obj(row.test_results);
  return {
    id: String(row.id),
    revision: Number(row.revision),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    commitUrl: String(row.commit_url),
    commitSha: str(row.commit_sha),
    testResults: {
      testCommand: field(results, "testCommand", "test_command"),
      testOutput: field(results, "testOutput", "test_output"),
      exitCode: Number(field(results, "exitCode", "exit_code") || 0),
    },
    metrics: list(row.metrics).map((m) => {
      const metric = obj(m);
      return { name: String(metric.name), value: Number(metric.value), unit: String(metric.unit) };
    }),
    summary: String(row.summary ?? ""),
    status: String(row.status),
    verificationMethod: str(row.verification_method),
    verifiedAt: ts(row.verified_at),
    runUrl: str(row.run_url),
    artifactId: num(row.artifact_id),
    artifactSha256: str(row.artifact_sha256),
    careerEvidenceId: str(row.career_evidence_id),
    createdAt: ts(row.created_at),
    updatedAt: ts(row.updated_at),
  };
};


const loadBlueprint = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${BP_COLS} FROM project_blueprints WHERE id = $1 AND user_id = $2 AND source = 'GAP'`, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

const loadRun = async (ctx: Ctx, projectId: string, runId: string): Promise<Row | null> =>
  one(ctx.deps.query, `SELECT ${RUN_COLS} FROM cli_runs WHERE id = $1 AND user_id = $2 AND project_id = $3`, [runId, ctx.user.id, projectId]);

const loadRunById = async (ctx: Ctx, runId: string): Promise<Row | null> =>
  one(ctx.deps.query, `SELECT ${RUN_READ_COLS} FROM cli_runs WHERE id = $1 AND user_id = $2`, [runId, ctx.user.id]);

const runFor = async (ctx: Ctx, projectId: string, runId: string, expected: number): Promise<Row> => {
  const run = await loadRun(ctx, projectId, runId);
  if (!run) {throw notFound();}
  if (Number(run.revision) !== expected) {throw conflict(run.revision);}
  return run;
};

const failedUpdate = async (ctx: Ctx, table: string, id: string): Promise<never> => {
  const current = await one(ctx.deps.query, `SELECT revision FROM ${table} WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!current) {throw notFound();}
  throw conflict(current.revision);
};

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

const manifest = async (row: Row): Promise<Row> => {
  const bp = blueprintDto(row);
  const readme = "# " + bp.title + "\n\n## Problem\n" + bp.problem + "\n\n## Solution\n" + bp.solution + "\n";
  let tasks = "";
  for (const task of bp.tasks) {
    tasks += "## " + task.title + "\n" + task.description + "\n\nAcceptance:\n";
    for (const a of task.acceptance) {tasks += "- " + a + "\n";}
    tasks += "\n";
  }
  const files = [];
  for (const [path, content] of [["README.md", readme], ["docs/tasks.md", tasks]]) {
    files.push({ path, encoding: "utf8", content, sha256: await sha256Hex(content) });
  }
  return { projectId: bp.id, blueprintRevision: bp.revision, files };
};

export const listProjects = async (ctx: Ctx): Promise<Response> => {
  const appRaw = ctx.url.searchParams.get("applicationId");
  const params: Array<unknown> = [ctx.user.id];
  const where = ["user_id = $1", "source = 'GAP'"];
  if (appRaw) {
    const app = parseUuid(appRaw);
    if (!app) {throw fieldError("applicationId", "must be a UUID");}
    params.push(app);
    where.push(`application_id = $${params.length}`);
  }
  return listPage(ctx.deps.query, ctx.rid, BP_COLS, "project_blueprints", where, params, pageOf(ctx.url), blueprintDto);
};

export const getProject = async (ctx: Ctx, idRaw: string): Promise<Response> =>
  data(200, blueprintDto(await loadBlueprint(ctx, requireUuid(idRaw, "id"))), ctx.rid);

export const selectProject = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { expectedRevision: { kind: "int", required: true } });
  const expected = Number(values.expectedRevision);
  const bp = await loadBlueprint(ctx, id);
  if (Number(bp.revision) !== expected) {throw conflict(bp.revision);}
  if (bp.state !== "DRAFT" && bp.state !== "SELECTED") {throw transition("blueprint cannot be selected from " + bp.state);}
  const now = ts(ctx.now);
  const updated = await one(ctx.deps.query,
    "UPDATE project_blueprints SET revision = revision + 1, state = 'SELECTED', updated_at = $3 WHERE id = $1 AND user_id = $2 AND revision = $4 RETURNING id",
    [id, ctx.user.id, now, expected]);
  if (!updated) {await failedUpdate(ctx, "project_blueprints", id);}
  const next = { ...bp, state: "SELECTED", updated_at: now, revision: expected + 1 };
  return data(200, { blueprint: blueprintDto(next), manifest: await manifest(next) }, ctx.rid);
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
    id: crypto.randomUUID(), revision: 1, project_id: projectId, application_id: bp.application_id, provider,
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
    id: crypto.randomUUID(), revision: 1, project_id: projectId, run_id: runId, commit_url: commitUrl, commit_sha: run.commit_sha ?? null,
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

const ACCESS_PATHS = new Set(["CREDIT", "BYOK"]);

const accessDto = (row: Row) => ({ id: String(row.id), status: String(row.state), path: str(row.access_path) });

const loadBlueprintAccess = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query,
    "SELECT id, state, access_path FROM project_blueprints WHERE id = $1 AND user_id = $2 AND source = 'GRAPH'",
    [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

export const getBlueprintAccess = async (ctx: Ctx, idRaw: string): Promise<Response> =>
  data(200, accessDto(await loadBlueprintAccess(ctx, requireUuid(idRaw, "id"))), ctx.rid);

const assertCreditPath = async (ctx: Ctx, id: string, plan: string): Promise<void> => {
  if (plan === "FREE") {
    const used = await one(ctx.deps.query,
      "SELECT 1 AS used FROM project_blueprints WHERE user_id = $1 AND access_path = 'CREDIT' AND id <> $2 AND source = 'GRAPH' LIMIT 1",
      [ctx.user.id, id]);
    if (used) {throw new HttpError(403, "PLAN_REQUIRED", "free credit trial already used");}
  } else if (plan !== "PRO" && plan !== "ULTRA") {
    throw new HttpError(403, "PLAN_REQUIRED", "credit path requires a paid plan");
  }
  if (await availableThisMonth(ctx, plan) <= 0n) {
    throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");
  }
};

export const recordBlueprintAccess = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { path: { kind: "str", required: true } });
  const path = String(values.path);
  if (!ACCESS_PATHS.has(path)) {throw fieldError("path", "must be CREDIT or BYOK");}
  const bp = await loadBlueprintAccess(ctx, id);
  if (str(bp.access_path) === path) {return data(200, accessDto(bp), ctx.rid);}
  if (bp.access_path) {
    throw new HttpError(409, "ACCESS_PATH_LOCKED", "access path already chosen", { path: String(bp.access_path) });
  }
  if (path === "CREDIT") {await assertCreditPath(ctx, id, String(ctx.user.plan ?? "FREE").toUpperCase());}
  const updated = await one(ctx.deps.query,
    "UPDATE project_blueprints SET access_path = $3, updated_at = $4 WHERE id = $1 AND user_id = $2 AND access_path IS NULL RETURNING id, state, access_path",
    [id, ctx.user.id, path, ts(ctx.now)]);
  if (updated) {return data(200, accessDto(updated), ctx.rid);}
  const latest = await loadBlueprintAccess(ctx, id);
  if (str(latest.access_path) === path) {return data(200, accessDto(latest), ctx.rid);}
  throw new HttpError(409, "ACCESS_PATH_LOCKED", "access path already chosen", { path: str(latest.access_path) });
};

const installationIdOf = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const activeInstallation = async (ctx: Ctx): Promise<Row | null> =>
  one(ctx.deps.query,
    "SELECT installation_id, account_login, created_at FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [ctx.user.id]);

const loadGraphBlueprint = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${GRAPH_BP_COLS} FROM project_blueprints WHERE id = $1 AND user_id = $2 AND source = 'GRAPH'`, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

const repoDto = (row: Row) => ({
  blueprintId: String(row.id),
  repoId: num(row.repo_id),
  repoFullName: str(row.repo_full_name),
  visibility: str(row.repo_visibility),
  defaultBranch: str(row.repo_default_branch),
  registeredAt: ts(row.repo_registered_at),
});

const base64 = (value: string): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) {binary += String.fromCharCode(byte);}
  return btoa(binary);
};

const githubApi = async (ctx: Ctx, token: string, url: string, init: RequestInit = {}): Promise<Response> =>
  github(ctx)(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
    },
  });

const commitFile = async (ctx: Ctx, token: string, repoFullName: string, path: string, content: string): Promise<void> => {
  const url = `https://api.github.com/repos/${repoFullName}/contents/${path}`;
  const payload = JSON.stringify({ message: "chore: initialize project from Push", content: base64(content) });
  let res = await githubApi(ctx, token, url, { method: "PUT", body: payload });
  if (res.status === 422) {
    const existing = await githubApi(ctx, token, url);
    const sha = existing.ok ? str(obj(await existing.json()).sha) : null;
    if (sha) {res = await githubApi(ctx, token, url, { method: "PUT", body: JSON.stringify({ message: "chore: initialize project from Push", content: base64(content), sha }) });}
  }
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not commit the initial files");}
};

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const registerBlueprintRepo = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const id = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, { repoFullName: { kind: "str", required: true } });
  const repoFullName = String(values.repoFullName);
  if (!REPO_NAME.test(repoFullName)) {throw fieldError("repoFullName", "must be owner/name");}
  const bp = await loadGraphBlueprint(ctx, id);
  const registered = str(bp.repo_full_name);
  if (registered === repoFullName && bp.repo_registered_at) {return data(200, repoDto(bp), ctx.rid);}
  if (registered && registered !== repoFullName) {throw new HttpError(409, "REPO_LOCKED", "another repository is already registered");}
  const installation = await activeInstallation(ctx);
  const installationId = installationIdOf(installation?.installation_id);
  if (!installation || installationId === null) {throw new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub before registering a repository");}
  const token = await installationToken(ctx, installationId, { repo: repoFullName });
  const res = await githubApi(ctx, token, `https://api.github.com/repos/${repoFullName}`);
  if (res.status === 404) {throw notFound();}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the repository");}
  const repo = obj(await res.json());
  const owner = String(obj(repo.owner).login ?? "");
  const expectedOwner = str(installation.account_login);
  if (expectedOwner && owner.toLowerCase() !== expectedOwner.toLowerCase()) {
    throw new HttpError(403, "FORBIDDEN", "repository is not owned by the connected GitHub account");
  }
  const connectedAt = Date.parse(String(ts(installation.created_at) ?? ""));
  const createdAt = Date.parse(String(repo.created_at ?? ""));
  if (Number.isFinite(connectedAt) && Number.isFinite(createdAt) && createdAt + 60_000 < connectedAt) {
    throw new HttpError(403, "FORBIDDEN", "repository was created before the GitHub connection");
  }
  const title = String(bp.title ?? "");
  for (const file of initialFiles(title, bp.content)) {await commitFile(ctx, token, repoFullName, file.path, file.content);}
  const now = ts(ctx.now);
  const visibility = String(repo.visibility ?? (repo.private === true ? "private" : "public")).toUpperCase();
  const defaultBranch = String(repo.default_branch ?? "main");
  const updated = await one(ctx.deps.query,
    "UPDATE project_blueprints SET repo_id = $3, repo_full_name = $4, repo_visibility = $5, repo_default_branch = $6, repo_registered_at = $7, updated_at = $7 WHERE id = $1 AND user_id = $2 AND source = 'GRAPH' RETURNING id, repo_id, repo_full_name, repo_visibility, repo_default_branch, repo_registered_at",
    [id, ctx.user.id, Number(repo.id), repoFullName, visibility, defaultBranch, now]);
  if (!updated) {throw notFound();}
  return data(200, repoDto(updated), ctx.rid);
};

export const createActionRun = async (ctx: Ctx, idRaw: string): Promise<Response> => {
  const projectId = requireUuid(idRaw, "id");
  const { values } = await strictBody(ctx.request, {
    runner: { kind: "str", required: true },
    provider: { kind: "str" },
  });
  if (values.runner !== "GITHUB_ACTIONS") {throw fieldError("runner", "must be GITHUB_ACTIONS");}
  const bp = await loadGraphBlueprint(ctx, projectId);
  const access = str(bp.access_path);
  if (!access) {throw new HttpError(409, "ACCESS_PATH_REQUIRED", "choose CREDIT or BYOK first");}
  const repoFullName = str(bp.repo_full_name);
  if (!repoFullName) {throw new HttpError(409, "REPO_REQUIRED", "register a repository first");}
  const provider = String(values.provider ?? (access === "CREDIT" ? "PUSH" : "ANTHROPIC")).toUpperCase();
  if (!ACTION_PROVIDERS.has(provider)) {throw fieldError("provider", "unsupported provider");}
  if (access === "CREDIT" && await availableThisMonth(ctx, String(ctx.user.plan ?? "FREE").toUpperCase()) <= 0n) {
    throw new HttpError(402, "INSUFFICIENT_CREDITS", "insufficient credits");
  }
  if (!["DRAFT", "SELECTED", "IN_PROGRESS"].includes(String(bp.state))) {throw transition("blueprint cannot start a run from " + bp.state);}
  const prompt = tasksMarkdown(String(bp.title ?? ""), bp.content);
  const payloadHash = await hashJson({ runner: "GITHUB_ACTIONS", provider, projectId, repoFullName, prompt });
  const now = ts(ctx.now);
  const runId = crypto.randomUUID();
  const done = await one(ctx.deps.query,
    `WITH ok AS (SELECT 1 FROM project_blueprints WHERE id = $3 AND user_id = $2 AND source = 'GRAPH' AND revision = $9 AND state IN ('DRAFT','SELECTED','IN_PROGRESS')),
     run AS (INSERT INTO cli_runs (id, user_id, revision, project_id, application_id, provider, working_directory, executable, arguments, prompt, payload_hash, state, launch_status, approval_id, device_id, detected_version, started_at, finished_at, failure_reason, exit_code, commit_sha, stdout_hash, stderr_hash, created_at, updated_at, runner, repo_full_name)
       SELECT $1, $2, 1, $3, NULL, $4, NULL, NULL, '[]'::jsonb, $5, $6, 'APPROVAL_REQUIRED', 'NOT_CLAIMED', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, $7, $7, 'GITHUB_ACTIONS', $8 FROM ok RETURNING id),
     bp AS (UPDATE project_blueprints SET revision = revision + 1, state = 'IN_PROGRESS', updated_at = $7
       FROM run WHERE project_blueprints.id = $3 AND project_blueprints.user_id = $2 AND project_blueprints.revision = $9 RETURNING project_blueprints.id)
     SELECT (SELECT count(*) FROM run)::int AS runs, (SELECT count(*) FROM bp)::int AS moved`,
    [runId, ctx.user.id, projectId, provider, prompt, payloadHash, now, repoFullName, Number(bp.revision)]);
  if (Number(done?.runs) !== 1 || Number(done?.moved) !== 1) {await failedUpdate(ctx, "project_blueprints", projectId);}
  return data(201, runDto({
    id: runId, revision: 1, project_id: projectId, application_id: null, provider, runner: "GITHUB_ACTIONS",
    repo_full_name: repoFullName, working_directory: null, executable: null, arguments: [], prompt, payload_hash: payloadHash,
    state: "APPROVAL_REQUIRED", launch_status: "NOT_CLAIMED", approval_id: null, device_id: null, detected_version: null,
    started_at: null, finished_at: null, failure_reason: null, exit_code: null, commit_sha: null, stdout_hash: null, stderr_hash: null,
    input_tokens: null, output_tokens: null, credit_used: null, created_at: now, updated_at: now,
  }), ctx.rid);
};

const dispatchWorkflow = async (ctx: Ctx, token: string, repoFullName: string, branch: string, runId: string, provider: string): Promise<{ workflowRunId: number | null; runUrl: string | null }> => {
  const base = `https://api.github.com/repos/${repoFullName}/actions/workflows/${WORKFLOW_FILE}`;
  const res = await githubApi(ctx, token, `${base}/dispatches?return_run_details=true`, {
    method: "POST",
    body: JSON.stringify({ ref: branch, inputs: { run_id: runId, provider: provider.toLowerCase() } }),
  });
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "workflow dispatch failed");}
  if (res.status === 200) {
    const body = obj(await res.json());
    const id = Number(body.workflow_run_id);
    if (Number.isSafeInteger(id) && id > 0) {return { workflowRunId: id, runUrl: str(body.run_url) ?? str(body.html_url) };}
  }
  const listed = await githubApi(ctx, token, `${base}/runs?event=workflow_dispatch&per_page=1`);
  if (!listed.ok) {return { workflowRunId: null, runUrl: null };}
  const runs = list(obj(await listed.json()).workflow_runs).map(obj);
  const latest = runs[0];
  const id = latest ? Number(latest.id) : 0;
  return Number.isSafeInteger(id) && id > 0 ? { workflowRunId: id, runUrl: str(latest.html_url) } : { workflowRunId: null, runUrl: null };
};

const BYOK_DAILY_LIMIT = 5;
const START_FAILURE_LIMIT = 3;

/** §3.6: one concurrent run per account, five BYOK dispatches a day, and a stop after repeated failures. */
const assertStartLimits = async (ctx: Ctx, access: string): Promise<void> => {
  const busy = await one(ctx.deps.query,
    "SELECT 1 AS busy FROM cli_runs WHERE user_id = $1 AND runner = 'GITHUB_ACTIONS' AND state = 'RUNNING' LIMIT 1",
    [ctx.user.id]);
  if (busy) {throw new HttpError(409, "RUN_IN_PROGRESS", "another GitHub Actions run is in progress");}
  if (access === "BYOK") {
    const since = new Date(ctx.now.getTime() - 86_400_000).toISOString();
    const used = await one(ctx.deps.query,
      "SELECT count(*)::int AS n, min(started_at) AS oldest FROM cli_runs WHERE user_id = $1 AND key_mode = 'BYOK' AND started_at >= $2",
      [ctx.user.id, since]);
    if (Number(used?.n ?? 0) >= BYOK_DAILY_LIMIT) {
      throw new HttpError(429, "BYOK_DAILY_LIMIT", "BYOK runs are limited to 5 per day", {
        retryAfterSec: Math.max(1, Math.ceil((Date.parse(String(used?.oldest)) + 86_400_000 - ctx.now.getTime()) / 1000)),
      });
    }
  }
  const recent = await query(ctx.deps.query,
    "SELECT state FROM cli_runs WHERE user_id = $1 AND runner = 'GITHUB_ACTIONS' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT $2",
    [ctx.user.id, START_FAILURE_LIMIT]);
  if (recent.rows.length === START_FAILURE_LIMIT && recent.rows.every((row) => String(row.state) === "FAILED")) {
    throw new HttpError(429, "TOO_MANY_FAILURES", "too many consecutive failed runs");
  }
};

const byokKey = (value: unknown): string => {
  const key = typeof value === "string" ? value.trim() : "";
  if (key.length < 20 || key.length > 512) {throw fieldError("key", "must be the provider API key");}
  return key;
};

export const startActionRun = async (ctx: Ctx, runRaw: string): Promise<Response> => {
  const runId = requireUuid(runRaw, "id");
  const { values } = await strictBody(ctx.request, { approvalId: { kind: "uuid", required: true }, key: { kind: "str" } });
  const approvalId = String(values.approvalId);
  const run = await loadRunById(ctx, runId);
  if (!run) {throw notFound();}
  if (String(run.runner ?? "DEVICE_CLI") !== "GITHUB_ACTIONS") {throw transition("run is not a GitHub Actions run");}
  if (run.state !== "APPROVAL_REQUIRED") {throw transition("run cannot start from " + run.state);}
  const bp = await loadGraphBlueprint(ctx, String(run.project_id));
  const access = str(bp.access_path);
  if (!access) {throw new HttpError(409, "ACCESS_PATH_REQUIRED", "choose CREDIT or BYOK first");}
  if (access === "CREDIT" && String(run.provider) !== "PUSH") {throw fieldError("provider", "the credit path uses the Push provider");}
  if (access === "BYOK" && String(run.provider) !== "ANTHROPIC") {throw fieldError("provider", "BYOK supports an Anthropic key");}
  let key = access === "BYOK" ? byokKey(values.key) : null;
  const repoFullName = str(bp.repo_full_name);
  if (!repoFullName) {throw new HttpError(409, "REPO_REQUIRED", "register a repository first");}
  const branch = str(bp.repo_default_branch) ?? "main";
  const installation = await activeInstallation(ctx);
  const installationId = installationIdOf(installation?.installation_id);
  if (!installation || installationId === null) {throw new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub before starting a run");}
  const approval = await one(ctx.deps.query,
    "SELECT revision, kind, target_id, payload_hash, status, expires_at FROM approvals WHERE id = $1 AND user_id = $2",
    [approvalId, ctx.user.id]);
  if (!approval) {throw approvalRequired("approval not found");}
  if (String(approval.kind) !== "PROJECT_RUN" || String(approval.target_id) !== runId) {throw approvalRequired("approval does not cover this target");}
  if ((approval.expires_at !== null && approval.expires_at !== undefined) && ctx.now.getTime() > Date.parse(String(ts(approval.expires_at)))) {throw approvalRequired("approval expired");}
  if (String(approval.status) !== "APPROVED") {throw approvalRequired("approval is not approved");}
  if (run.payload_hash && String(approval.payload_hash) !== String(run.payload_hash)) {throw approvalStale("approved content has changed");}
  await assertStartLimits(ctx, access);
  const plan = String(ctx.user.plan ?? "FREE").toUpperCase();
  if (access === "CREDIT") {
    await requireAgentConsent(ctx, { ownFiles: false });
    await assertCreditPath(ctx, String(run.project_id), plan);
  }
  const now = ts(ctx.now);
  let reserved: bigint | null = null;
  if (access === "CREDIT") {reserved = await reserveRunCredits(ctx, runId, plan);}
  const done = await one(ctx.deps.query,
    `WITH ap AS (UPDATE approvals SET revision = revision + 1, status = 'CONSUMED', consumed_at = $3, updated_at = $3
       WHERE id = $1 AND user_id = $2 AND revision = $4 AND kind = 'PROJECT_RUN' AND target_id = $5 AND status = 'APPROVED'
         AND EXISTS (SELECT 1 FROM cli_runs WHERE id = $5 AND user_id = $2 AND revision = $6 AND state = 'APPROVAL_REQUIRED' FOR NO KEY UPDATE) RETURNING id),
     run AS (UPDATE cli_runs SET revision = revision + 1, state = 'RUNNING', approval_id = ap.id, started_at = $3, updated_at = $3
       FROM ap WHERE cli_runs.id = $5 AND cli_runs.user_id = $2 AND cli_runs.revision = $6 RETURNING cli_runs.id)
     SELECT id FROM run`,
    [approvalId, ctx.user.id, now, Number(approval.revision), runId, Number(run.revision)]);
  if (!done) {
    const latest = await loadRunById(ctx, runId);
    if (reserved !== null) {await releaseRunCredits(ctx, runId);}
    if (latest && Number(latest.revision) !== Number(run.revision)) {throw conflict(latest.revision);}
    await failedUpdate(ctx, "approvals", approvalId);
  }
  let token: string | null = null;
  let secretWritten = false;
  let managedHash = "";
  try {
    token = await installationToken(ctx, installationId, { repo: repoFullName });
    let secretValue: string;
    if (access === "CREDIT") {
      const issued = await issueRunKey(ctx, runId, reserved ?? 0n, async (hash) => {
        managedHash = hash;
        await query(ctx.deps.query, "UPDATE project_run_credits SET managed_key_hash = $2, updated_at = $3 WHERE run_id = $1", [runId, hash, now]);
      }, "project");
      secretValue = issued.key;
    } else {
      secretValue = key ?? "";
    }
    await putRunSecret(ctx, token, repoFullName, secretValue);
    secretWritten = true;
    secretValue = "";
    key = null;
    const details = await dispatchWorkflow(ctx, token, repoFullName, branch, runId, String(run.provider));
    await query(ctx.deps.query,
      "UPDATE cli_runs SET revision = revision + 1, workflow_run_id = $3, run_url = $4, key_mode = $6, secret_name = $7, updated_at = $5 WHERE id = $1 AND user_id = $2",
      [runId, ctx.user.id, details.workflowRunId, details.runUrl, now, access, RUN_SECRET]);
    return data(200, runDto({
      ...run, revision: Number(run.revision) + 1, state: "RUNNING", approval_id: approvalId, started_at: now,
      workflow_run_id: details.workflowRunId, run_url: details.runUrl, updated_at: now,
    }), ctx.rid);
  } catch (error) {
    if (secretWritten && token) {await deleteRunSecret(ctx, token, repoFullName);}
    if (managedHash) {await revokeRunKey(ctx, managedHash);}
    if (reserved !== null) {await releaseRunCredits(ctx, runId);}
    await query(ctx.deps.query,
      "UPDATE cli_runs SET revision = revision + 1, state = 'FAILED', failure_reason = $3, finished_at = $4, updated_at = $4 WHERE id = $1 AND user_id = $2",
      [runId, ctx.user.id, "workflow start failed", now]);
    throw error instanceof HttpError ? error : new HttpError(502, "GITHUB_API_ERROR", "workflow start failed");
  }
};

export const getActionRun = async (ctx: Ctx, runRaw: string): Promise<Response> => {
  const runId = requireUuid(runRaw, "id");
  const run = await loadRunById(ctx, runId);
  if (!run) {throw notFound();}
  const rows = await query(ctx.deps.query,
    `SELECT ${PEV_READ_COLS} FROM project_evidence WHERE user_id = $1 AND run_id = $2 ORDER BY created_at ASC, id ASC`,
    [ctx.user.id, runId]);
  return data(200, { run: runDto(run), evidence: rows.rows.map(evidenceDto) }, ctx.rid);
};

export const dispatchProjects = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === "/api/v1/projects") {return method === "GET" ? listProjects(ctx) : null;}
  if (path === "/api/v1/projects/blueprints") {return null;}
  const access = path.match(/^\/api\/v1\/projects\/blueprints\/([^/]+)\/access$/);
  if (access && method === "POST") {return recordBlueprintAccess(ctx, access[1]);}
  const repo = path.match(/^\/api\/v1\/projects\/blueprints\/([^/]+)\/repo$/);
  if (repo && method === "POST") {return registerBlueprintRepo(ctx, repo[1]);}
  const actionRuns = path.match(/^\/api\/v1\/projects\/blueprints\/([^/]+)\/runs$/);
  if (actionRuns && method === "POST") {return createActionRun(ctx, actionRuns[1]);}
  const actionRun = path.match(/^\/api\/v1\/projects\/runs\/([^/]+)(\/start)?$/);
  if (actionRun) {
    if (!actionRun[2] && method === "GET") {return getActionRun(ctx, actionRun[1]);}
    if (actionRun[2] && method === "POST") {return startActionRun(ctx, actionRun[1]);}
  }
  const blueprint = path.match(/^\/api\/v1\/projects\/blueprints\/([^/]+)$/);
  if (blueprint && method === "GET") {return getBlueprintAccess(ctx, blueprint[1]);}
  const run = path.match(/^\/api\/v1\/projects\/([^/]+)\/runs\/([^/]+)\/(start|launch|recover|result)$/);
  if (run && method === "POST") {
    if (run[3] === "start") {return startRun(ctx, run[1], run[2]);}
    if (run[3] === "launch") {return reportLaunch(ctx, run[1], run[2]);}
    if (run[3] === "recover") {return recoverRun(ctx, run[1], run[2]);}
    return reportResult(ctx, run[1], run[2]);
  }
  const m = path.match(/^\/api\/v1\/projects\/([^/]+)(?:\/(select|runs|evidence))?$/);
  if (!m) {return null;}
  const [, id, sub] = m;
  if (!sub && method === "GET") {return getProject(ctx, id);}
  if (sub === "select" && method === "POST") {return selectProject(ctx, id);}
  if (sub === "runs" && method === "GET") {return listRuns(ctx, id);}
  if (sub === "runs" && method === "POST") {return createRun(ctx, id);}
  if (sub === "evidence" && method === "GET") {return listProjectEvidence(ctx, id);}
  if (sub === "evidence" && method === "POST") {return createProjectEvidence(ctx, id);}
  return null;
};
