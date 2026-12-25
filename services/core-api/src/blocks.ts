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
export const lockPair = async (q: Query, a: string, b: string): Promise<void> => {
  await query(q, "SELECT pg_advisory_xact_lock(hashtextextended(LEAST($1::uuid, $2::uuid)::text || GREATEST($1::uuid, $2::uuid)::text, 0))", [a, b]);
};

/** Hidden by the operator, until the end date passes. `row` is the posts or post_comments alias. */
export const hiddenNow = (row: string): string =>
  `(${row}.hidden_at IS NOT NULL AND (${row}.hidden_until IS NULL OR ${row}.hidden_until > now()))`;

/** This reader can read this post or comment: no block with its author, and not hidden from them. */
export const readable = (reader: string, row: string): string =>
  `(${noBlockBetween(reader, `${row}.user_id`)} AND (${row}.user_id = ${reader} OR NOT ${hiddenNow(row)}))`;
