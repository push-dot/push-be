import { one, query } from "./db.ts";
import type { Query } from "./db.ts";

/** A block works both ways: neither person reads or reaches the other. `a` and `b` are SQL expressions for two user ids. A guest id matches no row. */
export const blockedBetween = (a: string, b: string): string =>
  `(EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.blocker_id = ${a} AND ub.blocked_id = ${b})
    OR EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.blocker_id = ${b} AND ub.blocked_id = ${a}))`;

export const noBlockBetween = (a: string, b: string): string => `NOT ${blockedBetween(a, b)}`;

export const isBlockedBetween = async (q: Query, a: string, b: string): Promise<boolean> =>
  Boolean(await one(q, `SELECT 1 AS blocked WHERE ${blockedBetween("$1", "$2")}`, [a, b]));

export const hasBlocked = async (q: Query, blocker: string, blocked: string): Promise<boolean> =>
  Boolean(await one(q, "SELECT 1 AS blocked FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2", [blocker, blocked]));

/** One block or follow between the same two people at a time, held to the end of the transaction. */
/** One direction: `blocker` has not blocked `blocked`. For the offer lists, which keep an offer for the one who was blocked. */
export const notBlockedBy = (blocker: string, blocked: string): string =>
  `NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ${blocker} AND b.blocked_id = ${blocked})`;

export const lockPair = async (q: Query, a: string, b: string): Promise<void> => {
  await query(q, "SELECT pg_advisory_xact_lock(hashtextextended(LEAST($1::uuid, $2::uuid)::text || GREATEST($1::uuid, $2::uuid)::text, 0))", [a, b]);
};
