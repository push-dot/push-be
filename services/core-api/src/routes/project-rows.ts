import { one } from "../db.ts";
import { HttpError } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";

export const BP_COLS = "id, user_id, revision, application_id, gap_analysis_id, title, skills, problem, solution, tasks, completion_criteria, metrics, estimated_effort, state, created_at, updated_at";
export const RUN_COLS = "id, user_id, revision, project_id, application_id, provider, working_directory, executable, arguments, prompt, payload_hash, state, launch_status, approval_id, device_id, detected_version, started_at, finished_at, failure_reason, exit_code, commit_sha, stdout_hash, stderr_hash, created_at, updated_at";
export const PEV_COLS = "id, user_id, revision, project_id, run_id, commit_url, commit_sha, test_results, metrics, summary, status, verification_method, verified_at, career_evidence_id, created_at, updated_at";

export type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

export const notFound = (): HttpError => new HttpError(404, "NOT_FOUND", "resource not found");
export const conflict = (current: unknown): HttpError => new HttpError(409, "REVISION_CONFLICT", "resource was modified", { currentRevision: Number(current) });
export const transition = (message: string): HttpError => new HttpError(409, "INVALID_TRANSITION", message);
export const approvalRequired = (message: string): HttpError => new HttpError(409, "APPROVAL_REQUIRED", message);
export const approvalStale = (message: string): HttpError => new HttpError(409, "APPROVAL_STALE", message);

export const list = (value: unknown): Array<unknown> => (Array.isArray(value) ? value : []);
export const obj = (value: unknown): Row => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {});
export const str = (value: unknown): string | null => ((value === null || value === undefined) ? null : String(value));
export const num = (value: unknown): number | null => ((value === null || value === undefined) ? null : Number(value));
const field = (o: Row, camel: string, snake: string) => String((camel in o ? o[camel] : o[snake]) ?? "");

export const blueprintDto = (row: Row) => {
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

export const runDto = (row: Row) => ({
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

export const evidenceDto = (row: Row) => {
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


export const loadBlueprint = async (ctx: Ctx, id: string): Promise<Row> => {
  const row = await one(ctx.deps.query, `SELECT ${BP_COLS} FROM project_blueprints WHERE id = $1 AND user_id = $2 AND source = 'GAP'`, [id, ctx.user.id]);
  if (!row) {throw notFound();}
  return row;
};

export const loadRun = async (ctx: Ctx, projectId: string, runId: string): Promise<Row | null> =>
  one(ctx.deps.query, `SELECT ${RUN_COLS} FROM cli_runs WHERE id = $1 AND user_id = $2 AND project_id = $3`, [runId, ctx.user.id, projectId]);

export const runFor = async (ctx: Ctx, projectId: string, runId: string, expected: number): Promise<Row> => {
  const run = await loadRun(ctx, projectId, runId);
  if (!run) {throw notFound();}
  if (Number(run.revision) !== expected) {throw conflict(run.revision);}
  return run;
};

export const failedUpdate = async (ctx: Ctx, table: string, id: string): Promise<never> => {
  const current = await one(ctx.deps.query, `SELECT revision FROM ${table} WHERE id = $1 AND user_id = $2`, [id, ctx.user.id]);
  if (!current) {throw notFound();}
  throw conflict(current.revision);
};
