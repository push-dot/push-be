import { one, query } from "./db.ts";
import type { Row } from "./db.ts";
import { errorForLog } from "./error-log.ts";
import { HttpError } from "./http.ts";
import { disableRunKey } from "./openrouter-keys.ts";
import { github } from "./outside.ts";
import { managedKeyOf, releaseRunCredits } from "./project-run-credits.ts";
import { asObject, installationIdOf, installationToken } from "./routes/github-app.ts";
import { deleteRunSecretFor, handleWorkflowRun } from "./routes/github-webhook.ts";
import { dropRunKey, STALE_MS } from "./run-settle.ts";
import type { JobCtx } from "./types.ts";

// GitHub Actions runs that nothing else closes: the start died halfway, or GitHub's report never arrived.

const PASS = 20;
/** A run GitHub still cannot be asked about this long after its start is given up. */
const GONE_AFTER_MS = 7 * 24 * 60 * 60_000;

const STRANDED = `SELECT r.id, r.user_id, r.state, r.workflow_run_id::text AS workflow_run_id, r.repo_full_name, r.started_at
  FROM cli_runs r LEFT JOIN project_run_credits h ON h.run_id = r.id
  WHERE r.runner = 'GITHUB_ACTIONS' AND (
    (r.state = 'APPROVAL_REQUIRED' AND h.status = 'RESERVED' AND h.ended_at IS NULL AND h.created_at < $1)
    OR (r.started_at < $1 AND (r.state = 'RUNNING'
      OR (r.state IN ('VERIFIED', 'FAILED') AND r.workflow_run_id IS NOT NULL AND h.status = 'RESERVED' AND h.ended_at IS NULL))))
  ORDER BY COALESCE(r.started_at, h.created_at) LIMIT ${PASS}`;

const NEVER_STARTED = `UPDATE project_run_credits SET status = 'RELEASED', updated_at = $2
  WHERE run_id = $1 AND status = 'RESERVED' AND ended_at IS NULL
    AND EXISTS (SELECT 1 FROM cli_runs WHERE id = $1 AND state = 'APPROVAL_REQUIRED')`;

const FAIL = "UPDATE cli_runs SET revision = revision + 1, state = 'FAILED', failure_reason = $2, finished_at = $3, updated_at = $3 WHERE id = $1";
const FAIL_UNDISPATCHED = `${FAIL} AND workflow_run_id IS NULL AND state = 'RUNNING'`;
const FAIL_UNKNOWN = `${FAIL} AND state = 'RUNNING'`;

const endKey = async (ctx: JobCtx, runId: string): Promise<void> => {
  const managed = await managedKeyOf(ctx, runId);
  if (!managed || managed.revoked) {return;}
  await disableRunKey(ctx, managed.hash);
  await dropRunKey(ctx, "project_run", runId, managed.hash);
};

/** The state comes last, so that a stop in between leaves the run to be taken up again. */
const fail = async (ctx: JobCtx, run: Row, update: string, reason: string): Promise<void> => {
  await endKey(ctx, String(run.id));
  // A finished run's secret was the webhook's to delete, and a later run of the repository may hold it now.
  if (run.state === "RUNNING") {await deleteRunSecretFor(ctx, run, String(run.repo_full_name));}
  await releaseRunCredits(ctx, String(run.id));
  await query(ctx.deps.query, update, [run.id, reason, ctx.now.toISOString()]);
};

/** GitHub's record of the run, or null when GitHub cannot be asked about it any more. */
const workflowRunOf = async (ctx: JobCtx, run: Row): Promise<ReturnType<typeof asObject> | null> => {
  const installation = await one(ctx.deps.query,
    "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [run.user_id]);
  const installationId = installationIdOf(installation?.installation_id);
  if (installationId === null) {return null;}
  const repo = String(run.repo_full_name);
  const token = await installationToken(ctx, installationId, { repo });
  const res = await github(ctx)(`https://api.github.com/repos/${repo}/actions/runs/${String(run.workflow_run_id)}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (res.status === 404) {return null;}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the workflow run");}
  return asObject(await res.json());
};

const close = async (ctx: JobCtx, run: Row): Promise<void> => {
  if (run.state === "APPROVAL_REQUIRED") {
    await query(ctx.deps.query, NEVER_STARTED, [run.id, ctx.now.toISOString()]);
    await endKey(ctx, String(run.id));
    return;
  }
  if (!run.workflow_run_id) {
    await fail(ctx, run, FAIL_UNDISPATCHED, "workflow start failed");
    return;
  }
  const old = ctx.now.getTime() - new Date(String(run.started_at)).getTime() > GONE_AFTER_MS;
  // GitHub may refuse for good (a repository taken from the installation), and such a run would fill every pass.
  const workflow = await workflowRunOf(ctx, run).catch((error: unknown) => {
    console.error(`stranded run ${String(run.id)} not read: ${errorForLog(error)}`);
    return null;
  });
  if (!workflow) {
    if (old) {await fail(ctx, run, FAIL_UNKNOWN, "workflow run not found");}
    return;
  }
  if (workflow.status !== "completed") {return;}
  await handleWorkflowRun(ctx, {
    action: "completed", workflow_run: workflow, repository: { ...asObject(workflow.repository), full_name: String(run.repo_full_name) },
  });
};

/** Hourly. One run that fails is logged and left for the next hour. */
export const closeStrandedRuns = async (ctx: JobCtx): Promise<void> => {
  const { rows } = await query(ctx.deps.query, STRANDED, [new Date(ctx.now.getTime() - STALE_MS).toISOString()]);
  for (const run of rows) {
    try {
      await close(ctx, run);
    } catch (error) {
      console.error(`stranded run ${String(run.id)} not closed: ${errorForLog(error)}`);
    }
  }
};
