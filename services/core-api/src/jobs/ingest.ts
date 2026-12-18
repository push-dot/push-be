import type { Ctx } from "../types.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "./enqueue.ts";

export const enqueueIngest = async (ctx: Ctx, payload: Record<string, string>): Promise<{ jobId: string }> => {
  const queued = await enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type: "ingest",
    userId: ctx.user.id,
    plan: "FREE",
    payload,
  });
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher("q:ingest"), ctx.traceId ?? ctx.rid);
  return { jobId: queued.jobId };
};
