import { requireAgentConsent } from "../agent-consent.ts";
import { strictBody } from "../body.ts";
import { one, query } from "../db.ts";
import { HttpError, data, fieldError, hashJson, requireUuid } from "../http.ts";
import { ts } from "../page.ts";
import { deleteRunSecret, putRunSecret, RUN_SECRET } from "../github-secrets.ts";
import { issueRunKey, revokeRunKey } from "../openrouter-keys.ts";
import { availableThisMonth, releaseRunCredits, reserveRunCredits } from "../project-run-credits.ts";
import { tasksMarkdown, WORKFLOW_FILE } from "../project-repo-files.ts";
import { installationToken } from "./github-app.ts";
import type { Ctx } from "../types.ts";
import { RUN_COLS, PEV_COLS, str, transition, failedUpdate, runDto, obj, list, notFound, approvalRequired, approvalStale, conflict, evidenceDto } from "./project-rows.ts";
import type { Row } from "./project-rows.ts";
import { loadGraphBlueprint, ACTION_PROVIDERS, githubApi, activeInstallation, installationIdOf } from "./project-github.ts";
import { assertCreditPath } from "./blueprint-access.ts";

const RUN_READ_COLS = RUN_COLS + ", runner, repo_full_name, workflow_run_id, run_url, pr_url, input_tokens, output_tokens, credit_used";
const PEV_READ_COLS = PEV_COLS + ", run_url, artifact_id, artifact_sha256";

const loadRunById = async (ctx: Ctx, runId: string): Promise<Row | null> =>
  one(ctx.deps.query, `SELECT ${RUN_READ_COLS} FROM cli_runs WHERE id = $1 AND user_id = $2`, [runId, ctx.user.id]);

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
  const runId = ctx.rowId ?? crypto.randomUUID();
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
