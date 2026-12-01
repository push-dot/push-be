import { one } from "../db.ts";
import { HttpError, data, fieldError, parseUuid, requireUuid, sha256Hex } from "../http.ts";
import { userForActAs } from "../internal-auth.ts";
import { enqueueIngest } from "../jobs/ingest.ts";
import type { Ctx } from "../types.ts";
import { readObject } from "./recruiting-shared.ts";

const OWNED = {
  evidenceId: "SELECT 1 FROM career_evidence WHERE id = $1 AND user_id = $2",
  documentId: "SELECT 1 FROM documents WHERE id = $1 AND user_id = $2",
} as const;

type Target = keyof typeof OWNED;

const TARGETS: ReadonlyArray<Target> = ["evidenceId", "documentId"];

const sameSecret = async (left: string, right: string): Promise<boolean> => {
  const a = await sha256Hex(left);
  const b = await sha256Hex(right);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {diff |= a.charCodeAt(i) ^ b.charCodeAt(i);}
  return diff === 0;
};

const actingUser = async (ctx: Ctx): Promise<string> => {
  const expected = (ctx.env.INTERNAL_API_SECRET || "").trim();
  const presented = ctx.request.headers.get("x-push-internal-secret") || "";
  const userId = parseUuid(ctx.request.headers.get("x-push-act-as") || "");
  if (!expected || !(await sameSecret(presented, expected)) || !userId) {
    throw new HttpError(401, "UNAUTHORIZED", "unauthorized");
  }
  return userId;
};

export const requestIngest = async (ctx: Ctx): Promise<Response> => {
  const userId = await actingUser(ctx);
  const body = await readObject(ctx.request);
  const targets = TARGETS.filter((key) => body[key] !== undefined);
  if (targets.length !== 1) {throw fieldError("evidenceId", "exactly one of evidenceId or documentId is required");}
  const [target] = targets;
  const id = requireUuid(String(body[target]), target);
  if (!(await one(ctx.deps.query, OWNED[target], [id, userId]))) {
    throw new HttpError(404, "NOT_FOUND", "resource not found");
  }
  const user = await userForActAs(ctx.deps.query, { userId, companyId: null });
  const { jobId } = await enqueueIngest({ ...ctx, user }, { [target]: id });
  return data(202, { jobId }, ctx.rid);
};
