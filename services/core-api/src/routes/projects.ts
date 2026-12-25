import { strictBody } from "../body.ts";
import { one } from "../db.ts";
import { data, fieldError, parseUuid, requireUuid, sha256Hex } from "../http.ts";
import { listPage, pageOf, ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { blueprintDto, BP_COLS, loadBlueprint, conflict, transition, failedUpdate } from "./project-rows.ts";
import type { Row } from "./project-rows.ts";
import { recordBlueprintAccess, getBlueprintAccess } from "./blueprint-access.ts";
import { registerBlueprintRepo } from "./project-github.ts";
import { createActionRun, getActionRun, startActionRun } from "./project-actions.ts";
import { startRun, reportLaunch, recoverRun, reportResult, listRuns, createRun } from "./project-runs.ts";
import { listProjectEvidence, createProjectEvidence } from "./project-evidence.ts";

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

const listProjects = async (ctx: Ctx): Promise<Response> => {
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

const getProject = async (ctx: Ctx, idRaw: string): Promise<Response> =>
  data(200, blueprintDto(await loadBlueprint(ctx, requireUuid(idRaw, "id"))), ctx.rid);

const selectProject = async (ctx: Ctx, idRaw: string): Promise<Response> => {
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
