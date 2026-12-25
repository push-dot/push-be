import { one, query } from "./db.ts";
import type { Query } from "./db.ts";
import { HttpError } from "./http.ts";
import type { Ctx } from "./types.ts";

/** What a first try leaves for its repeats: ids only. */
export type Outcome = { userId?: string; signupId?: string; created?: boolean };

/** The row this request holds. `at` tells it apart from a later claim of the same key. */
export type Claim = { path: string; key: string; at: string };

export const SIGN_IN_REPEAT_MS = 10 * 60 * 1000;

export const conflict = (): HttpError => new HttpError(409, "IDEMPOTENCY_CONFLICT", "idempotency key conflict");

export const purgeSignInRepeats = async (q: Query, now: Date): Promise<void> => {
  await query(q, "DELETE FROM sign_in_repeats WHERE created_at <= $1", [new Date(now.getTime() - SIGN_IN_REPEAT_MS).toISOString()]);
};

const markDone = async (q: Query, claim: Claim, outcome: Outcome): Promise<void> => {
  const row = await one(q,
    "UPDATE sign_in_repeats SET state = 'DONE', user_id = $4, signup_id = $5, created = $6 WHERE path = $1 AND key = $2 AND created_at = $3 AND state = 'RUNNING' RETURNING key",
    [claim.path, claim.key, claim.at, outcome.userId ?? null, outcome.signupId ?? null, outcome.created === true]);
  // Another request took the claim over: undo this one.
  if (!row) {throw conflict();}
};

/**
 * Runs the writes that make a sign-in step succeed. With a claim they and the "done" mark are one transaction, so no
 * success is left without its mark. Without one, they run as they are.
 */
export const finishSignInStep = async <T extends Outcome>(ctx: Ctx, work: (inner: Ctx) => Promise<T>): Promise<T> => {
  const claim = ctx.repeat;
  if (!claim) {return work(ctx);}
  const run = async (q: Query): Promise<T> => {
    const outcome = await work({ ...ctx, deps: { ...ctx.deps, query: q } });
    await markDone(q, claim, outcome);
    return outcome;
  };
  return ctx.deps.transaction ? ctx.deps.transaction(run) : run(ctx.deps.query);
};
