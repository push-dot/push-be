import { usageFromArtifact } from "../artifact-usage.ts";
import { auditActorFromRequest, recordAuditEvent } from "../audit.ts";
import { base64ToBytes, hmacSha256Hex } from "../crypto.ts";
import { one, query } from "../db.ts";
import type { Query, Row } from "../db.ts";
import { deleteRunSecret } from "../github-secrets.ts";
import { revokeUserAuthorization, storeUserAuthorization, userAuthorization } from "../github-user.ts";
import { HttpError, data, noContent, randomToken } from "../http.ts";
import type { JsonObject } from "../json.ts";
import { ts } from "../page.ts";
import { projectRunCostMicro } from "../code-run-prices.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { disableRunKey } from "../openrouter-keys.ts";
import { managedKeyOf, releaseRunCredits } from "../project-run-credits.ts";
import { dropRunKey, endRun, closeSoon } from "../run-settle.ts";
import { formatJsonTimestamp } from "../time.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";

const BASE = "/api/v1/integrations/github";
const CALLBACK = BASE + "/app/callback";
const WEBHOOK = "/api/v1/webhooks/github";
const APP_REDIRECT = "push://integrations/github/callback";
const STATE_TTL_MS = 600_000;

const SELECT = "SELECT installation_id, account_login, created_at FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1";
const UPSERT = "INSERT INTO github_installations (user_id, installation_id, account_login, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (installation_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_login = COALESCE(EXCLUDED.account_login, github_installations.account_login), deleted_at = NULL";
const DISCONNECT = "UPDATE github_installations SET deleted_at = $2 WHERE user_id = $1 AND deleted_at IS NULL";
const INSERT_STATE = "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1, 'github', '', 'push://integrations/github/callback', '', $2, $3, $4, 'GITHUB_APP')";
const TAKE_STATE = "DELETE FROM oauth_states WHERE state = $1 RETURNING state, expires_at, user_id, purpose";
const INSTALL_CREATED = "UPDATE github_installations SET account_login = COALESCE($2, account_login), deleted_at = NULL WHERE installation_id = $1";
const INSTALL_DELETED = "UPDATE github_installations SET deleted_at = $2 WHERE installation_id = $1";

const notConfigured = (message: string): HttpError => new HttpError(503, "NOT_CONFIGURED", message);
const unauthenticated = (message: string): HttpError => new HttpError(401, "UNAUTHENTICATED", message);
const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const asObject = (value: unknown): JsonObject => (isJsonObject(value) ? value : {});

const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

const installationIdOf = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const signatureMatches = (header: string, expected: string): boolean => {
  const presented = header.startsWith("sha256=") ? header.slice(7) : "";
  if (presented.length !== expected.length) {return false;}
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);}
  return diff === 0;
};

/** Back to the app. Every redirect carries the state the browser came with, so the app can match its attempt. */
const redirect = (status: string, state: string, reason?: string): Response => {
  const params = new URLSearchParams({ status });
  if (reason) {params.set("reason", reason);}
  params.set("state", state);
  return new Response(null, { status: 302, headers: { location: `${APP_REDIRECT}?${params.toString()}` } });
};

const tlv = (tag: number, body: Array<number>): Array<number> => {
  const length = body.length;
  const head = length < 0x80 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return [tag, ...head, ...body];
};

const pkcs8FromPkcs1 = (pkcs1: Uint8Array): Uint8Array => {
  const rsa = tlv(0x30, [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);
  return new Uint8Array(tlv(0x30, [0x02, 0x01, 0x00, ...rsa, ...tlv(0x04, [...pkcs1])]));
};

const privateKey = (pem: string): Uint8Array => {
  const match = pem.replaceAll(String.raw`\n`, "\n").match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!match) {throw new Error("unreadable private key");}
  const der = base64ToBytes(match[2].replaceAll(/\s+/g, ""));
  return match[1] === "RSA PRIVATE KEY" ? pkcs8FromPkcs1(der) : der;
};

const bytesOf = (value: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(value.byteLength);
  new Uint8Array(copy).set(value);
  return copy;
};

const base64url = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) {bin += String.fromCharCode(byte);}
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/**
 * What an installation token may touch: one repository ("owner/name"), and, when given, only these
 * permissions. Without permissions the token keeps the app's, limited to that repository.
 */
export interface TokenScope {
  /** Absent: every repository of the installation (listing them needs no more than metadata). */
  repo?: string;
  permissions?: Readonly<Record<string, "read" | "write">>;
}

/** Code runs: push the session branch and open its pull request. */
export const CODE_PUSH = { contents: "write", pull_requests: "write", metadata: "read" } as const;
/** Opening a pull request for a branch that is already pushed. The head and base refs are read through contents. */
export const PULL_REQUEST_WRITE = { contents: "read", pull_requests: "write", metadata: "read" } as const;
/** Listing the repositories an installation can reach. */
export const METADATA_READ = { metadata: "read" } as const;
/** Reading files of one repository. */
export const CONTENTS_READ = { contents: "read", metadata: "read" } as const;

export const installationToken = async (ctx: Ctx, installationId: number, scope: TokenScope): Promise<string> => {
  if (!ctx.env.GITHUB_APP_ID || !ctx.env.GITHUB_APP_PRIVATE_KEY) {throw notConfigured("github app is not configured");}
  const token = await appToken(ctx);
  const http = ctx.deps.fetch ?? fetch;
  const body: JsonObject = scope.repo === undefined ? {} : { repositories: [scope.repo.split("/")[1] ?? ""] };
  if (scope.permissions) {body.permissions = { ...scope.permissions };}
  const res = await http(`https://api.github.com/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify(body),
  });
  // 422: the installation cannot reach that repository, or the app lacks a permission asked for.
  if (res.status === 422) {throw new HttpError(403, "GITHUB_REPO_NOT_ALLOWED", "the GitHub App cannot access this repository");}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not mint an installation token");}
  const value = String(asObject(await res.json()).token ?? "");
  if (!value) {throw new HttpError(502, "GITHUB_API_ERROR", "could not mint an installation token");}
  return value;
};

const appToken = async (ctx: Ctx): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "pkcs8", bytesOf(privateKey(String(ctx.env.GITHUB_APP_PRIVATE_KEY))), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const encoder = new TextEncoder();
  const seconds = Math.floor(ctx.now.getTime() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(encoder.encode(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: ctx.env.GITHUB_APP_ID })));
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64url(signature)}`;
};

const accountLogin = async (ctx: Ctx, installationId: number): Promise<string | null> => {
  if (!ctx.env.GITHUB_APP_ID || !ctx.env.GITHUB_APP_PRIVATE_KEY) {return null;}
  try {
    const token = await appToken(ctx);
    const http = ctx.deps.fetch ?? fetch;
    const res = await http(`https://api.github.com/app/installations/${installationId}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "push-core",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!res.ok) {return null;}
    return String(asObject(asObject(await res.json()).account).login ?? "") || null;
  } catch {
    return null;
  }
};

const load = (ctx: Ctx) => one(ctx.deps.query, SELECT, [ctx.user.id]);

const statusOf = (ctx: Ctx, row: Awaited<ReturnType<typeof load>>) => ({
  enabled: Boolean(ctx.env.GITHUB_APP_ID && ctx.env.GITHUB_APP_SLUG),
  connected: Boolean(row),
  installationId: row ? installationIdOf(row.installation_id) : null,
  accountLogin: row && row.account_login !== null && row.account_login !== undefined ? String(row.account_login) : null,
  connectedAt: row ? ts(row.created_at) : null,
});

const notConnected = (): HttpError => new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub first");

export const githubStatus = async (ctx: Ctx): Promise<Response> => {
  const row = await load(ctx);
  // A user token reaches nothing without the installation, so it only counts while installed.
  const user = row ? await userAuthorization(ctx, ctx.user.id) : { authorized: false, login: null };
  const status = statusOf(ctx, row);
  // enabled false hides the entry; the connection itself still shows, so it can be disconnected.
  return data(200, { ...status, enabled: status.enabled && termsApply(ctx), userAuthorized: user.authorized, userLogin: user.login }, ctx.rid);
};

interface IssuedState {
  state: string;
  expiresAt: string;
}

const newState = async (ctx: Ctx): Promise<IssuedState> => {
  const state = randomToken();
  const expiresAt = addMs(ctx, STATE_TTL_MS);
  await query(ctx.deps.query, INSERT_STATE, [state, expiresAt, ts(ctx.now), ctx.user.id]);
  return { state, expiresAt };
};

export const githubInstall = async (ctx: Ctx): Promise<Response> => {
  const slug = ctx.env.GITHUB_APP_SLUG;
  if (!ctx.env.GITHUB_APP_ID || !slug || !termsApply(ctx)) {throw notConfigured("github app is not configured");}
  const { state, expiresAt } = await newState(ctx);
  const installUrl = `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`;
  return data(200, { installUrl, state, expiresAt }, ctx.rid);
};

/** User authorization of the GitHub App, for an installed user whose user token is missing or lapsed. */
export const githubAuthorize = async (ctx: Ctx): Promise<Response> => {
  const clientId = ctx.env.GITHUB_APP_CLIENT_ID;
  if (!clientId || !ctx.env.GITHUB_APP_CLIENT_SECRET || !ctx.env.TOKEN_ENCRYPTION_KEY || !termsApply(ctx)) {
    throw notConfigured("github user authorization is not configured");
  }
  if (!await load(ctx)) {throw notConnected();}
  const { state, expiresAt } = await newState(ctx);
  const params = new URLSearchParams({ client_id: clientId, state, redirect_uri: callbackOrigin(ctx, "github_app") + CALLBACK });
  return data(200, { authorizeUrl: `https://github.com/login/oauth/authorize?${params.toString()}`, state, expiresAt }, ctx.rid);
};

/**
 * GitHub sends the browser here after an install (setup_action, installation_id), after a user
 * authorization (code), or both when the app requests user authorization during installation.
 * Every outcome redirects to the app with the state; failures carry status=error and a reason.
 */
export const githubCallback = async (ctx: Ctx): Promise<Response> => {
  const params = ctx.url.searchParams;
  const state = params.get("state") || "";
  const rec = await one(ctx.deps.query, TAKE_STATE, [state]);
  if (!rec || rec.purpose !== "GITHUB_APP" || rec.user_id === null || rec.user_id === undefined) {
    return redirect("error", state, "invalid_state");
  }
  if (ctx.now.getTime() > Date.parse(String(ts(rec.expires_at)))) {return redirect("error", state, "state_expired");}
  // The user cancelled the authorization on GitHub.
  if (params.get("error")) {return redirect("error", state, "authorization_denied");}
  const userId = String(rec.user_id);
  const setupAction = params.get("setup_action") || "";
  if (setupAction === "install") {
    const installationId = installationIdOf(params.get("installation_id"));
    if (installationId === null) {return redirect("error", state, "missing_installation");}
    const login = await accountLogin(ctx, installationId);
    await query(ctx.deps.query, UPSERT, [userId, installationId, login, ts(ctx.now)]);
  }
  const code = params.get("code") || "";
  if (code) {
    const reason = await storeUserAuthorization(ctx, userId, code).catch(() => "exchange_failed");
    // An install or update above still stands; the app asks for authorization again while userAuthorized is false.
    if (reason && !setupAction) {return redirect("error", state, reason);}
  }
  if (setupAction === "install") {return redirect("connected", state);}
  return redirect(setupAction || !code ? "updated" : "authorized", state);
};

export const githubDisconnect = async (ctx: Ctx): Promise<Response> => {
  await revokeUserAuthorization(ctx, ctx.user.id);
  await query(ctx.deps.query, DISCONNECT, [ctx.user.id, ts(ctx.now)]);
  return noContent(ctx.rid);
};

interface InstallationRepo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
}

const REPOS_PER_PAGE = 100;
/** shortcut: at most 1000 repositories are listed; page the response when an installation needs more. */
const REPO_PAGES_MAX = 10;

/** Repositories the user's installation can reach, through a metadata-only installation token. */
export const githubRepos = async (ctx: Ctx): Promise<Response> => {
  const installationId = installationIdOf((await load(ctx))?.installation_id);
  if (installationId === null) {throw notConnected();}
  const token = await installationToken(ctx, installationId, { permissions: METADATA_READ });
  const http = ctx.deps.fetch ?? fetch;
  const repos: Array<InstallationRepo> = [];
  for (let page = 1; page <= REPO_PAGES_MAX; page++) {
    const res = await http(`https://api.github.com/installation/repositories?per_page=${REPOS_PER_PAGE}&page=${page}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "push-core",
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not list the repositories");}
    const body = asObject(await res.json());
    const list = Array.isArray(body.repositories) ? body.repositories : [];
    for (const item of list) {
      const repo = asObject(item);
      if (typeof repo.full_name !== "string" || !repo.full_name) {continue;}
      repos.push({
        fullName: repo.full_name,
        private: repo.private === true,
        defaultBranch: typeof repo.default_branch === "string" ? repo.default_branch : "",
      });
    }
    if (list.length < REPOS_PER_PAGE) {break;}
  }
  return data(200, repos, ctx.rid);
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

const artifactOf = async (ctx: Ctx, userId: string, repo: string, workflowRunId: number): Promise<{ artifact: Row | null; token: string | null }> => {
  try {
    const installation = await one(ctx.deps.query, "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [userId]);
    const installationId = installationIdOf(installation?.installation_id);
    if (installationId === null) {return { artifact: null, token: null };}
    const token = await installationToken(ctx, installationId, { repo });
    const res = await (ctx.deps.fetch ?? fetch)(`https://api.github.com/repos/${repo}/actions/runs/${workflowRunId}/artifacts`, {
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
const deleteRunSecretFor = async (ctx: Ctx, run: Row, repo: string): Promise<void> => {
  const failed = async (): Promise<void> => {
    await query(ctx.deps.query,
      "UPDATE cli_runs SET secret_delete_failed = true, updated_at = $3 WHERE id = $1 AND user_id = $2",
      [run.id, run.user_id, ts(ctx.now)]);
    console.error("project run secret deletion failed", { runId: String(run.id), repo });
  };
  try {
    const installation = await one(ctx.deps.query, "SELECT installation_id FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [run.user_id]);
    const installationId = installationIdOf(installation?.installation_id);
    if (installationId === null) {await failed(); return;}
    const token = await installationToken(ctx, installationId, { repo });
    if (!await deleteRunSecret(ctx, token, repo)) {await failed();}
  } catch {
    await failed();
  }
};

const handleWorkflowRun = async (ctx: Ctx, payload: JsonObject): Promise<void> => {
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
    if (liveKey) {await dropRunKey(ctx, "project_run", String(run.id), liveKey);}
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

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_FILES_MAX = 50;

/**
 * Files and folders of one repository the user's GitHub App installation can read, for an @ file mention.
 * Default branch, whole tree, paths containing `query` (case ignored), at most 50 in tree order.
 */
export const githubRepoFiles = async (ctx: Ctx): Promise<Response> => {
  const repo = ctx.url.searchParams.get("repo") ?? "";
  if (!REPO_NAME.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new HttpError(400, "VALIDATION_ERROR", "repo must be owner/name", { field: "repo" });
  }
  const needle = (ctx.url.searchParams.get("query") ?? "").trim().toLowerCase();
  if (needle.length > 200) {throw new HttpError(400, "VALIDATION_ERROR", "query must be at most 200 characters", { field: "query" });}
  const installation = await one(ctx.deps.query, SELECT, [ctx.user.id]);
  const installationId = Number(installation?.installation_id);
  if (!installation || !Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub first");
  }
  const token = await installationToken(ctx, installationId, { repo, permissions: CONTENTS_READ });
  const res = await (ctx.deps.fetch ?? fetch)(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
  });
  // 409 is an empty repository: no commit, so no files.
  if (res.status === 409) {return data(200, [], ctx.rid);}
  if (res.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the repository files");}
  const tree = asObject(await res.json()).tree;
  const files: Array<{ path: string; kind: "file" | "dir" }> = [];
  for (const item of Array.isArray(tree) ? tree : []) {
    if (files.length >= REPO_FILES_MAX) {break;}
    const entry = asObject(item);
    const path = typeof entry.path === "string" ? entry.path : "";
    const kind = entry.type === "blob" ? "file" : entry.type === "tree" ? "dir" : null;
    if (!path || !kind || (needle && !path.toLowerCase().includes(needle))) {continue;}
    files.push({ path, kind });
  }
  return data(200, files, ctx.rid);
};

export const isGithubCallback = (method: string, path: string): boolean => method === "GET" && path === CALLBACK;
export const isGithubWebhook = (method: string, path: string): boolean => method === "POST" && path === WEBHOOK;

const MAX_CONTENT = 200_000;

const printable = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 32) {return false;}
  }
  return true;
};

const validContentPath = (path: string): boolean =>
  path.length > 0 && path.length <= 500 && !path.includes("\\") && printable(path);

/** O-191: one file from a repository the user's GitHub App installation can read. */
export const githubContents = async (ctx: Ctx): Promise<Response> => {
  if (ctx.env.GITHUB_READ_ENABLED !== "true" || !termsApply(ctx)) {
    throw new HttpError(403, "FEATURE_DISABLED", "github read tools are not enabled");
  }
  const repo = ctx.url.searchParams.get("repo") ?? "";
  const path = ctx.url.searchParams.get("path") ?? "";
  if (!REPO_NAME.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new HttpError(400, "VALIDATION_ERROR", "repo must be owner/name", { field: "repo" });
  }
  if (!validContentPath(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw new HttpError(400, "VALIDATION_ERROR", "path must be a file path", { field: "path" });
  }
  const installation = await one(ctx.deps.query, SELECT, [ctx.user.id]);
  const installationId = Number(installation?.installation_id);
  if (!installation || !Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new HttpError(409, "GITHUB_NOT_CONNECTED", "connect GitHub first");
  }
  const token = await installationToken(ctx, installationId, { repo, permissions: CONTENTS_READ });
  const encoded = path.split("/").map((part) => encodeURIComponent(part)).join("/");
  const res = await (ctx.deps.fetch ?? fetch)(`https://api.github.com/repos/${repo}/contents/${encoded}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "push-core",
      "x-github-api-version": "2022-11-28",
    },
  });
  if (res.status === 404) {throw new HttpError(404, "NOT_FOUND", "resource not found");}
  if (!res.ok) {throw new HttpError(502, "GITHUB_API_ERROR", "could not read the repository file");}
  const rawBody: unknown = await res.json();
  if (Array.isArray(rawBody)) {
    return data(200, {
      path,
      kind: "dir",
      entries: rawBody.map((item) => String(asObject(item).name ?? "")).filter(Boolean).slice(0, 200),
    }, ctx.rid);
  }
  const body = asObject(rawBody);
  if (body.type !== "file" || typeof body.content !== "string") {
    throw new HttpError(415, "UNSUPPORTED_FILE", "not a regular file");
  }
  const bytes = base64ToBytes(body.content.replaceAll(/\s+/g, ""));
  const text = new TextDecoder().decode(bytes.slice(0, MAX_CONTENT));
  const actor = auditActorFromRequest(ctx.request, ctx.user.id);
  await recordAuditEvent(ctx.deps.query, {
    eventCode: "github.contents",
    trigger: actor.kind,
    step: "githubContents",
    actor,
    targetId: repo,
    args: { repo, path },
  });
  return data(200, { path, kind: "file", size: Number(body.size ?? bytes.length), text }, ctx.rid);
};

export const dispatchGithub = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (path === BASE && method === "GET") {return githubStatus(ctx);}
  if (path === BASE && method === "DELETE") {return githubDisconnect(ctx);}
  if (path === BASE + "/install" && method === "POST") {return githubInstall(ctx);}
  if (path === BASE + "/authorize" && method === "POST") {return githubAuthorize(ctx);}
  if (path === BASE + "/repos" && method === "GET") {return githubRepos(ctx);}
  if (path === BASE + "/repo-files" && method === "GET") {return githubRepoFiles(ctx);}
  if (path === BASE + "/contents" && method === "GET") {return githubContents(ctx);}
  if (isGithubCallback(method, path)) {return githubCallback(ctx);}
  if (isGithubWebhook(method, path)) {return githubWebhook(ctx);}
  return null;
};
