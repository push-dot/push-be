import { github } from "../outside.ts";
import { strictBody } from "../body.ts";
import { one } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { ts } from "../page.ts";
import { initialFiles } from "../project-repo-files.ts";
import { installationToken } from "./github-app.ts";
import type { Ctx } from "../types.ts";
import { notFound, num, str, obj } from "./project-rows.ts";
import type { Row } from "./project-rows.ts";

const GRAPH_BP_COLS = "id, user_id, revision, title, content, state, access_path, repo_id, repo_full_name, repo_visibility, repo_default_branch, repo_registered_at";
export const ACTION_PROVIDERS = new Set(["PUSH", "ANTHROPIC", "OPENAI"]);

export const installationIdOf = (value: unknown): number | null => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

export const activeInstallation = async (ctx: Ctx): Promise<Row | null> =>
  one(ctx.deps.query,
    "SELECT installation_id, account_login, created_at FROM github_installations WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [ctx.user.id]);

export const loadGraphBlueprint = async (ctx: Ctx, id: string): Promise<Row> => {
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

export const githubApi = async (ctx: Ctx, token: string, url: string, init: RequestInit = {}): Promise<Response> =>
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
