import { errorForLog } from "../error-log.ts";
import type { Ctx } from "../types.ts";
import { enqueueJob, kickDispatcher, withDispatcher } from "./enqueue.ts";

export const enqueueIngest = async (ctx: Ctx, payload: Record<string, string>, whileBlocked?: true): Promise<{ jobId: string }> => {
  const queued = await enqueueJob(ctx.deps.query, {
    now: ctx.now,
    type: "ingest",
    userId: ctx.user.id,
    plan: "FREE",
    payload,
    whileBlocked,
  });
  await withDispatcher(ctx.env, ctx.deps.fetch ?? fetch, () => kickDispatcher("q:ingest"), ctx.traceId ?? ctx.rid);
  return { jobId: queued.jobId };
};

/** For a change that is already stored and is what was asked for: the request answers for the change. */
export const enqueueIngestAfterSave = async (ctx: Ctx, payload: Record<string, string>): Promise<void> => {
  await enqueueIngest(ctx, payload, true).catch((error: unknown) => { console.error(`ingest of a stored change not queued: ${errorForLog(error)}`); });
};
