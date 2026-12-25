import { strictBody } from "../body.ts";
import { one } from "../db.ts";
import { HttpError, data, fieldError, requireUuid } from "../http.ts";
import { ts } from "../page.ts";
import { availableThisMonth } from "../project-run-credits.ts";
import type { Ctx } from "../types.ts";
import { str, notFound } from "./project-rows.ts";
import type { Row } from "./project-rows.ts";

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

export const assertCreditPath = async (ctx: Ctx, id: string, plan: string): Promise<void> => {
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
