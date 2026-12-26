/**
 * Shared Neon rate-limit lease. Each isolate map is one object, here or in
 * ratelimit-leases.ts, so a grant, a spend, and a waitUntil return see the same numbers.
 */

import { createIsolateCache } from "./cache.ts";
import type { Deps } from "../types.ts";
import { remoteHits, leases, streams, MAX_LEASE, LEASE_TTL_MS, armRelease } from "./ratelimit-leases.ts";
import type { Lease } from "./ratelimit-leases.ts";
import { RATE_SQL } from "./ratelimit-sql.ts";
import type { Row } from "./ratelimit-sql.ts";
import { ignored } from "../ignored.ts";

const hits = new Map<string, Array<number>>();
export const isolate = createIsolateCache();

// Reads stop this far under the shared cap so a burst of GETs leaves room
// for Python writes on the same `user:{id}:{minute}` row.
export function readCap(limit: number): number {
  if (limit < 10) {return limit;}
  return limit - Math.floor(limit / 10);
}

export function resetLimits(): void {
  hits.clear();
  remoteHits.clear();
  leases.clear();
  streams.clear();
  isolate.reset();
}
export function allow(key: string, limit: number, windowMs: number, nowMs: number): boolean {
  const list = hits.get(key) ?? [];
  const cutoff = nowMs - windowMs;
  const kept = list.filter((t) => t > cutoff);
  if (kept.length >= limit) {
    hits.set(key, kept);
    return false;
  }
  kept.push(nowMs);
  if (hits.size > 10_000) {
    for (const [name, times] of hits) {
      if (!times.some((t) => t > cutoff)) {hits.delete(name);}
    }
  }
  hits.set(key, kept);
  return true;
}

function rememberHits(bucket: string, row: Row | undefined, limit: number): void {
  if (!row || (row.hits === null || row.hits === undefined) || row.hits === "") {
    remoteHits.set(bucket, limit);
    return;
  }
  remoteHits.set(bucket, Number(row.hits));
}

export async function allowShared(
  deps: Deps, kind: string, key: string, limit: number, windowMs: number, now: Date,
): Promise<boolean> {
  const window = Math.floor(now.getTime() / 1000 / 60);
  const bucket = `${kind}:${key || "unknown"}:${window}`;
  const known = remoteHits.get(bucket);
  if (known !== undefined && known >= limit) {return false;}
  try {
    const rows = await deps.query(RATE_SQL, [bucket, window * 60 + 120, limit]);
    const row = rows[0];
    if (!row || (row.hits === null || row.hits === undefined) || row.hits === "") {
      remoteHits.set(bucket, limit);
      return false;
    }
    const n = Number(row.hits);
    remoteHits.set(bucket, n);
    return n <= limit;
  } catch {
    // Not logged: this runs on every request while the database is away.
    ignored("a missing table or a Neon blip: this isolate counts below, and the next request asks again");
  }
  return allow(bucket, limit, windowMs, now.getTime());
}
export function windowOf(moment: Date): number {
  return Math.floor(moment.getTime() / 1000 / 60);
}

export function rateParams(hash: string, moment: Date, limit: number, batch: number, release: number): Array<unknown> {
  const window = windowOf(moment);
  const size = Math.max(1, Math.min(MAX_LEASE, batch));
  return [
    hash, String(window), window * 60 + 120, readCap(limit), moment.getTime() / 1000,
    size, Math.max(0, release),
  ];
}
export function acceptGrant(
  cacheKey: string, row: Row, limit: number, nowMs: number, bucket: string, deps: Deps,
): boolean {
  rememberHits(cacheKey, row, limit);
  const hitsValue = row.hits;
  if ((hitsValue === null || hitsValue === undefined) || hitsValue === "" || Number(hitsValue) > limit) {
    leases.delete(cacheKey);
    return false;
  }
  const granted = Object.hasOwn(row, "granted")
    ? Number(row.granted)
    : 1;
  if (!Number.isFinite(granted) || granted <= 0) {
    remoteHits.set(cacheKey, limit);
    leases.delete(cacheKey);
    return false;
  }
  const left = Math.max(0, granted - 1);
  const prev = leases.get(cacheKey);
  const remaining = (prev?.remaining ?? 0) + left;
  const lease: Lease = {
    remaining,
    size: granted,
    expiresAt: nowMs + LEASE_TTL_MS,
    spent: remaining === 0,
    bucket,
    timer: prev?.timer ?? 0,
    hits: Number(hitsValue),
    cap: limit,
  };
  leases.set(cacheKey, lease);
  if (remaining > 0) {armRelease(deps, cacheKey);}
  if (Number(hitsValue) >= limit && remaining <= 0) {remoteHits.set(cacheKey, limit);}
  return true;
}
