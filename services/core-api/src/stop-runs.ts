import { github } from "./outside.ts";
import { query } from "./db.ts";
import { stopRunKeys } from "./openrouter-keys.ts";
import { endCodeSession, stopCodeSession } from "./routes/code-session.ts";
import { installationToken } from "./routes/github-app.ts";
import type { Ctx } from "./types.ts";

type Row = Awaited<ReturnType<typeof query>>["rows"][number];

/** The withdrawal answers after this long even when a run is slow to end; its key is off by then. */
const STOP_WAIT_MS = 10_000;

const RUNNING_SESSIONS = "SELECT id FROM code.code_sessions WHERE owner_user_id = $1 AND status = 'running'";

const RUNNING_WORKFLOWS = `SELECT r.repo_full_name, r.workflow_run_id, g.installation_id
  FROM cli_runs r CROSS JOIN LATERAL (SELECT installation_id FROM github_installations
    WHERE user_id = r.user_id AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1) g
  WHERE r.user_id = $1 AND r.state = 'RUNNING' AND r.key_mode = 'CREDIT' AND r.workflow_run_id IS NOT NULL`;

/** GitHub then reports the run as completed (cancelled), and routes/github-webhook.ts closes it and returns the hold. */
const cancelWorkflow = async (ctx: Ctx, repo: string, workflowRunId: string, installationId: number): Promise<boolean> => {
  const token = await installationToken(ctx, installationId, { repo });
  const res = await github(ctx)(`https://api.github.com/repos/${repo}/actions/runs/${workflowRunId}/cancel`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
      "user-agent": "push-core", "x-github-api-version": "2022-11-28",
    },
  });
  // 409: the workflow already ended.
  return res.ok || res.status === 409;
};

const stopAll = async (ctx: Ctx, what: string, sql: string, stop: (row: Row) => Promise<boolean>): Promise<void> => {
  const { rows } = await query(ctx.deps.query, sql, [ctx.user.id]);
  const ended = await Promise.allSettled(rows.map(stop));
  const left = ended.filter((one) => one.status === "rejected" || !one.value).length;
  if (left > 0) {console.error(`consent: ${left} ${what} could not be stopped`);}
};

/**
 * The user took the AI transfer agreement back: running Code turns and project runs on credits stop the way the stop
 * button stops them, and their keys are turned off as the second barrier. Never throws: the withdrawal stands either way.
 */
export const stopRuns = async (ctx: Ctx): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_WAIT_MS); });
  const work = Promise.allSettled([
    stopRunKeys(ctx),
    stopAll(ctx, "Code turns", RUNNING_SESSIONS, (row) => stopCodeSession(ctx, String(row.id))),
    stopAll(ctx, "project runs", RUNNING_WORKFLOWS, (row) =>
      cancelWorkflow(ctx, String(row.repo_full_name), String(row.workflow_run_id), Number(row.installation_id))),
  ]).then((parts) => {
    const failed = parts.filter((part) => part.status === "rejected").length;
    if (failed > 0) {console.error(`consent: ${failed} of 3 stop steps failed`);}
  });
  ctx.deps.waitUntil?.(work);
  await Promise.race([work, late]);
  clearTimeout(timer);
};

const OWN_KEY_SESSIONS = `SELECT DISTINCT session_id AS id FROM code_run_credits
  WHERE user_id = $1 AND own_key = $2 AND status = 'RESERVED' AND ended_at IS NULL`;

/** The user deleted the API key of a company: the runs that use it end with CODE_KEY_DELETED. One that cannot be reached gets no key for its next model call. */
export const stopOwnKeyRuns = async (ctx: Ctx, company: string): Promise<void> => {
  const { rows } = await query(ctx.deps.query, OWN_KEY_SESSIONS, [ctx.user.id, company]);
  const ended = await Promise.allSettled(rows.map((row) => endCodeSession(ctx, String(row.id), "CODE_KEY_DELETED")));
  const left = ended.filter((one) => one.status === "rejected" || !one.value).length;
  if (left > 0) {console.error(`code keys: ${left} runs could not be stopped`);}
};
