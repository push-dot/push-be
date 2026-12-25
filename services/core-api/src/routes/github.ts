import { github } from "../outside.ts";
import { auditActorFromRequest, recordAuditEvent } from "../audit.ts";
import { base64ToBytes } from "../crypto.ts";
import { one, query } from "../db.ts";
import { revokeUserAuthorization, storeUserAuthorization, userAuthorization } from "../github-user.ts";
import { HttpError, data, noContent, randomToken } from "../http.ts";
import { ts } from "../page.ts";
import { callbackOrigin } from "../oauth-origin.ts";
import { formatJsonTimestamp } from "../time.ts";
import { termsApply } from "../switches.ts";
import type { Ctx } from "../types.ts";
import { installationIdOf, notConfigured, accountLogin, installationToken, METADATA_READ, asObject, CONTENTS_READ } from "./github-app.ts";
import { isGithubWebhook, githubWebhook } from "./github-webhook.ts";

const BASE = "/api/v1/integrations/github";
const CALLBACK = BASE + "/app/callback";
const APP_REDIRECT = "push://integrations/github/callback";
const STATE_TTL_MS = 600_000;

const SELECT = "SELECT installation_id, account_login, created_at FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1";
const UPSERT = "INSERT INTO github_installations (user_id, installation_id, account_login, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (installation_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_login = COALESCE(EXCLUDED.account_login, github_installations.account_login), deleted_at = NULL";
const DISCONNECT = "UPDATE github_installations SET deleted_at = $2 WHERE user_id = $1 AND deleted_at IS NULL";
const INSERT_STATE = "INSERT INTO oauth_states (state, provider, code_challenge, redirect_uri, final_uri, expires_at, created_at, user_id, purpose) VALUES ($1, 'github', '', 'push://integrations/github/callback', '', $2, $3, $4, 'GITHUB_APP')";
const TAKE_STATE = "DELETE FROM oauth_states WHERE state = $1 RETURNING state, expires_at, user_id, purpose";

const addMs = (ctx: Ctx, ms: number): string => formatJsonTimestamp(new Date(ctx.now.getTime() + ms));

/** Back to the app. Every redirect carries the state the browser came with, so the app can match its attempt. */
const redirect = (status: string, state: string, reason?: string): Response => {
  const params = new URLSearchParams({ status });
  if (reason) {params.set("reason", reason);}
  params.set("state", state);
  return new Response(null, { status: 302, headers: { location: `${APP_REDIRECT}?${params.toString()}` } });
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

const githubStatus = async (ctx: Ctx): Promise<Response> => {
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

const githubInstall = async (ctx: Ctx): Promise<Response> => {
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

const githubDisconnect = async (ctx: Ctx): Promise<Response> => {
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
const githubRepos = async (ctx: Ctx): Promise<Response> => {
  const installationId = installationIdOf((await load(ctx))?.installation_id);
  if (installationId === null) {throw notConnected();}
  const token = await installationToken(ctx, installationId, { permissions: METADATA_READ });
  const http = github(ctx);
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

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_FILES_MAX = 50;

/**
 * Files and folders of one repository the user's GitHub App installation can read, for an @ file mention.
 * Default branch, whole tree, paths containing `query` (case ignored), at most 50 in tree order.
 */
const githubRepoFiles = async (ctx: Ctx): Promise<Response> => {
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
  const res = await github(ctx)(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`, {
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
const githubContents = async (ctx: Ctx): Promise<Response> => {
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
  const res = await github(ctx)(`https://api.github.com/repos/${repo}/contents/${encoded}`, {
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
