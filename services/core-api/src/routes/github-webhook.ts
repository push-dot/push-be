import { github } from "../outside.ts";
import { usageFromArtifact } from "../artifact-usage.ts";
import { hmacSha256Hex } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { deleteRunSecret } from "../github-secrets.ts";
import { HttpError, data } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { projectRunCostMicro } from "../code-run-prices.ts";
import { disableRunKey } from "../openrouter-keys.ts";
import { managedKeyOf, releaseRunCredits } from "../project-run-credits.ts";
import { dropRunKey, endRun, closeSoon } from "../run-settle.ts";
import type { Ctx, JobCtx } from "../types.ts";
import { asObject, installationIdOf, installationToken, notConfigured, unauthenticated } from "./github-app.ts";

const WEBHOOK = "/api/v1/webhooks/github";
const INSTALL_CREATED = "UPDATE github_installations SET account_login = COALESCE($2, account_login), deleted_at = NULL WHERE installation_id = $1";
const INSTALL_DELETED = "UPDATE github_installations SET deleted_at = $2 WHERE installation_id = $1";

const signatureMatches = (header: string, expected: string): boolean => {
  const presented = header.startsWith("sha256=") ? header.slice(7) : "";
  if (presented.length !== expected.length) {return false;}
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);}
  return diff === 0;
};

const handleInstallation = async (ctx: Ctx, payload: JsonObject): Promise<void> => {
  const installation = asObject(payload.installation);
  const installationId = installationIdOf(installation.id);
  if (installationId === null) {return;}
  const action = String(payload.action ?? "");
  if (action === "created") {
    const login = String(asObject(installation.account).login ?? "") || null;
    await query(ctx.deps.query, INSTALL_CREATED, [installationId, login]);
  } else if (action === "deleted") {
    await query(ctx.deps.query, INSTALL_DELETED, [installationId, ts(ctx.now)]);
  }
};

const artifactOf = async (ctx: JobCtx, userId: string, repo: string, workflowRunId: number): Promise<{ artifact: Row | null; token: string | null }> => {
  try {
    const installation = await one(ctx.deps.query, "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [userId]);
    const installationId = installationIdOf(installation?.installation_id);
    if (installationId === null) {return { artifact: null, token: null };}
    const token = await installationToken(ctx, installationId, { repo });
    const res = await github(ctx)(`https://api.github.com/repos/${repo}/actions/runs/${workflowRunId}/artifacts`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "push-core",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!res.ok) {return { artifact: null, token };}
    const artifacts = asObject(await res.json()).artifacts;
    const items = (Array.isArray(artifacts) ? artifacts : []).map(asObject).filter((item) => item.expired !== true);
    return { artifact: items.find((item) => item.name === "push-evidence") ?? items[0] ?? null, token };
  } catch {
    return { artifact: null, token: null };
  }
};

/** Deletes the run Secret; records a failed deletion on the run and logs without the key. */
export const deleteRunSecretFor = async (ctx: JobCtx, run: Row, repo: string): Promise<void> => {
  const failed = async (): Promise<void> => {
    await query(ctx.deps.query,
      "UPDATE cli_runs SET secret_delete_failed = true, updated_at = $3 WHERE id = $1 AND user_id = $2",
      [run.id, run.user_id, ts(ctx.now)]);
    console.error("project run secret deletion failed", { runId: String(run.id), repo });
  };
  try {
    // One name for every run of a repository: a run still going needs it, and deletes it at its own end.
    if (await one(ctx.deps.query,
      "SELECT 1 FROM cli_runs WHERE repo_full_name = $1 AND runner = 'GITHUB_ACTIONS' AND state = 'RUNNING' AND id <> $2 LIMIT 1",
      [repo, run.id])) {return;}
    const installation = await one(ctx.deps.query, "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [run.user_id]);
    const installationId = installationIdOf(installation?.installation_id);
    if (installationId === null) {await failed(); return;}
    const token = await installationToken(ctx, installationId, { repo });
    if (!await deleteRunSecret(ctx, token, repo)) {await failed();}
  } catch {
    await failed();
  }
};

export const handleWorkflowRun = async (ctx: JobCtx, payload: JsonObject): Promise<void> => {
  if (String(payload.action ?? "") !== "completed") {return;}
  const workflow = asObject(payload.workflow_run);
  const workflowRunId = Number(workflow.id);
  if (!Number.isSafeInteger(workflowRunId) || workflowRunId <= 0) {return;}
  const repository = asObject(payload.repository);
  const repo = String(repository.full_name ?? asObject(workflow.repository).full_name ?? "");
  if (!repo) {return;}
  const run = await one(ctx.deps.query,
    "SELECT id, user_id, revision, project_id, state, key_mode, secret_name FROM cli_runs WHERE workflow_run_id = $1 AND repo_full_name = $2",
    [workflowRunId, repo]);
  if (!run) {return;}
  const terminal = run.state === "VERIFIED" || run.state === "FAILED";
  const conclusion = String(workflow.conclusion ?? "");
  const succeeded = conclusion === "success";
  const headSha = String(workflow.head_sha ?? "") || null;
  const runUrl = String(workflow.html_url ?? "") || null;
  const pullRequests = Array.isArray(workflow.pull_requests) ? workflow.pull_requests : [];
  const prUrl = String(asObject(pullRequests[0]).html_url ?? "") || null;
  const htmlUrl = String(repository.html_url ?? "") || `https://github.com/${repo}`;
  const commitUrl = headSha ? `${htmlUrl}/commit/${headSha}` : (runUrl ?? htmlUrl);
  const now = ts(ctx.now);
  if (!terminal) {
    await query(ctx.deps.query,
      "UPDATE cli_runs SET revision = revision + 1, state = $3, finished_at = $4, failure_reason = $5, commit_sha = $6, run_url = $7, pr_url = $8, updated_at = $4 WHERE id = $1 AND user_id = $2",
      [run.id, run.user_id, succeeded ? "VERIFIED" : "FAILED", now, succeeded ? null : (conclusion || "workflow failed"), headSha, runUrl, prUrl]);
  }
  if (run.key_mode) {await deleteRunSecretFor(ctx, run, repo);}
  const managed = await managedKeyOf(ctx, String(run.id));
  const liveKey = managed && !managed.revoked ? managed.hash : null;
  // A disabled key still tells what the run spent; a deleted one does not.
  if (liveKey) {await disableRunKey(ctx, liveKey);}
  const free = async (): Promise<void> => {
    await releaseRunCredits(ctx, String(run.id));
    // A hold another delivery ended is charged from its key, which the charge then deletes.
    if (liveKey && !await one(ctx.deps.query, "SELECT 1 FROM project_run_credits WHERE run_id = $1 AND status = 'RESERVED'", [run.id])) {await dropRunKey(ctx, "project_run", String(run.id), liveKey);}
  };
  if (!succeeded) {
    if (run.key_mode === "CREDIT") {await free();}
    return;
  }
  const { artifact, token } = await artifactOf(ctx, String(run.user_id), repo, workflowRunId);
  const artifactId = artifact && Number.isSafeInteger(Number(artifact.id)) ? Number(artifact.id) : null;
  const digest = String(artifact?.digest ?? "");
  const artifactSha = digest.startsWith("sha256:") ? digest.slice(7) : (digest || null);
  if (run.key_mode === "CREDIT") {
    const usage = artifactId !== null && token ? await usageFromArtifact(ctx, token, repo, artifactId) : null;
    if (!usage) {await free();}
    else if (await endRun(ctx, "project_run", { id: String(run.id), userId: String(run.user_id) }, usage, { table: projectRunCostMicro(usage), container: 0n })) {
      closeSoon(ctx, "project_run", String(run.id));
    }
  }
  // The run row first: a second delivery of this result waits, then finds the evidence.
  const record = async (q: Query): Promise<void> => {
    await query(q, "SELECT 1 FROM cli_runs WHERE id = $1 FOR NO KEY UPDATE", [run.id]);
    await query(q,
      `INSERT INTO project_evidence (id, user_id, revision, project_id, run_id, commit_url, commit_sha, test_results, metrics, summary, status, verification_method, verified_at, career_evidence_id, created_at, updated_at, run_url, artifact_id, artifact_sha256)
       SELECT $1, $2, 1, $3, $4, $5, $6, '{}'::jsonb, '[]'::jsonb, $7, 'VERIFIED', 'GITHUB_ACTIONS', $8, NULL, $9, $9, $10, $11, $12
       WHERE NOT EXISTS (SELECT 1 FROM project_evidence WHERE run_id = $4 AND verification_method = 'GITHUB_ACTIONS')`,
      [crypto.randomUUID(), run.user_id, run.project_id, run.id, commitUrl, headSha, "GitHub Actions run " + (conclusion || "completed"), now, now, runUrl, artifactId, artifactSha]);
  };
  await (ctx.deps.transaction ? ctx.deps.transaction(record) : record(ctx.deps.query));
  await query(ctx.deps.query,
    "UPDATE project_blueprints SET revision = revision + 1, state = 'VERIFIED', updated_at = $2 WHERE id = $1 AND state = 'IN_PROGRESS'",
    [run.project_id, now]);
};

export const githubWebhook = async (ctx: Ctx): Promise<Response> => {
  const secret = ctx.env.GITHUB_APP_WEBHOOK_SECRET;
  if (!secret) {throw notConfigured("github webhook is not configured");}
  const raw = new Uint8Array(await ctx.request.arrayBuffer());
  const expected = await hmacSha256Hex(secret, raw);
  if (!signatureMatches(ctx.request.headers.get("x-hub-signature-256") || "", expected)) {
    throw unauthenticated("invalid webhook signature");
  }
  const event = ctx.request.headers.get("x-github-event");
  let payload: JsonObject;
  try {
    payload = asObject(JSON.parse(new TextDecoder().decode(raw)));
  } catch {
    throw new HttpError(400, "VALIDATION_ERROR", "invalid request body");
  }
  if (event === "installation") {await handleInstallation(ctx, payload);}
  else if (event === "workflow_run") {await handleWorkflowRun(ctx, payload);}
  return data(202, { received: true }, ctx.rid);
};
export const isGithubWebhook = (method: string, path: string): boolean => method === "POST" && path === WEBHOOK;
