import type { Deps } from "../types.ts";
import { ignored } from "../ignored.ts";
import { errorForLog } from "../error-log.ts";

// Buckets this isolate has seen filled. Further requests are rejected
// here and do not write Neon.
export const remoteHits = new Map<string, number>();
// Hits already added to the shared counter and not yet handed to a request.
// One number per token and minute. Concurrent grants add to it; they do not
// replace it. A request takes its unit out before it awaits, so a timer
// cannot give that unit back.
export interface Lease {
  remaining: number;
  size: number;
  expiresAt: number;
  spent: boolean;
  bucket: string;
  // Debounce token. An older timer sees a newer value and leaves the pool
  // untouched. The newest timer releases whatever `remaining` is then.
  timer: number;
  // Counter and read cap after the latest grant.
  hits: number;
  cap: number;
}
export const leases = new Map<string, Lease>();

// Open SSE streams are counted per user across isolates in concurrency_slots
// (openSharedStream). This isolate map is only the no-DB fallback for local
// dev and tests.
const MAX_STREAMS = 3;
const STREAM_TTL_MS = 60_000;
export const streams = new Map<string, number>();
const openStream = (key: string): (() => void) | null => {
  const open = streams.get(key) ?? 0;
  if (open >= MAX_STREAMS) {return null;}
  streams.set(key, open + 1);
  let released = false;
  return () => {
    if (released) {return;}
    released = true;
    const left = (streams.get(key) ?? 1) - 1;
    if (left > 0) {streams.set(key, left);}
    else {streams.delete(key);}
  };
};

export interface SharedStream {
  release: () => void;
  renew: () => Promise<void>;
}

export async function openSharedStream(
  deps: Deps, key: string,
): Promise<SharedStream | null | "unavailable"> {
  const slots = deps.slots;
  if (!slots) {
    const release = openStream(key);
    return release ? { release, renew: async () => {} } : null;
  }
  const scope = `sse:${key}`;
  const holder = crypto.randomUUID();
  try {
    if (!await slots.acquire(scope, holder, MAX_STREAMS, STREAM_TTL_MS)) {return null;}
  } catch (error) {
    console.warn(`stream slot not taken: ${errorForLog(error)}`);
    return "unavailable";
  }
  let released = false;
  return {
    release: () => {
      if (released) {return;}
      released = true;
      const pending = slots.release(scope, holder).catch(() => ignored("the row expires on its own"));
      if (deps.waitUntil) {deps.waitUntil(pending);}
    },
    renew: async () => {
      try { await slots.renew(scope, holder, STREAM_TTL_MS); }
      catch { ignored("the row expires on its own"); }
    },
  };
}

// A cold isolate claims 1. The batch doubles only after that grant is used
// up before it expires, and never past this cap. A wide lease stranded hits
// on isolates that never saw another request.
export const MAX_LEASE = 8;
export const LEASE_TTL_MS = 5000;
// Short enough that Workers still runs it after the response. A 5s timer
// never landed, so the row kept the unused hits.
const RELEASE_DELAY_MS = 250;

const RELEASE_SQL = "UPDATE rate_limits SET hits = GREATEST(0, hits - $2::int) "
  + "WHERE bucket = $1 AND $2::int > 0 RETURNING hits";

async function releaseLease(deps: Deps, lease: Lease): Promise<void> {
  if (lease.remaining <= 0) {return;}
  const amount = lease.remaining;
  lease.remaining = 0;
  lease.spent = false;
  try {
    await deps.query(RELEASE_SQL, [lease.bucket, amount]);
  } catch {
    return;
  }
}

// Give unused hits back when the minute rolls or this isolate handles
// another request after the lease TTL. The waitUntil timer covers isolates
// that never see that next request.
export async function releaseExpired(deps: Deps, nowMs: number, exceptKey = ""): Promise<void> {
  const currentWindow = exceptKey.includes(":") ? exceptKey.slice(exceptKey.lastIndexOf(":") + 1) : "";
  const due: Array<[string, Lease]> = [];
  for (const [key, lease] of leases) {
    if (key === exceptKey) {continue;}
    const window = key.slice(key.lastIndexOf(":") + 1);
    const minuteRolled = currentWindow !== "" && window !== currentWindow;
    if (lease.remaining > 0 && (minuteRolled || nowMs >= lease.expiresAt)) {due.push([key, lease]);}
  }
  // releaseLease takes the hits out before it awaits, so the map entries can
  // go now. Other tokens' leftovers must not add serial Neon round trips to
  // this request: they run together, after the response when possible.
  const returns = due.map(([key, lease]) => {
    const pending = releaseLease(deps, lease);
    leases.delete(key);
    remoteHits.delete(key);
    return pending;
  });
  if (!returns.length) {return;}
  const all = Promise.all(returns);
  if (deps.waitUntil) {deps.waitUntil(all);}
  else {await all;}
}

function nearCap(lease: Lease): boolean {
  const room = lease.cap - lease.hits;
  return lease.hits >= lease.cap - Math.floor(lease.cap / 8)
    || room < Math.max(lease.size, 1) * 16;
}

// A lone unused hit is not worth a Neon update while most of the cap is
// still free. Anything larger, and any leftover once the counter has
// climbed, still goes back.
function worthReturning(lease: Lease): boolean {
  if (lease.remaining <= 0) {return false;}
  if (lease.remaining <= 1 && lease.hits < Math.floor(lease.cap / 4)) {return false;}
  return true;
}

function releaseDelayMs(lease: Lease): number {
  const mostlyUnused = lease.remaining >= lease.size - 1 || lease.remaining * 2 >= lease.size;
  if (mostlyUnused && nearCap(lease)) {return 0;}
  return RELEASE_DELAY_MS;
}

// One timer per key. Whichever waitUntil fires last subtracts the whole
// unused pool, after taking it out of the local number so a second timer
// cannot subtract it again. The bucket is `user:{id}:{minute}`.
export function armRelease(deps: Deps, cacheKey: string): void {
  if (!deps.waitUntil) {return;}
  const lease = leases.get(cacheKey);
  if (!lease || !worthReturning(lease)) {return;}
  const epoch = ++lease.timer;
  const delay = releaseDelayMs(lease);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  deps.waitUntil((async () => {
    await sleep(delay);
    const current = leases.get(cacheKey);
    if (!current || current.timer !== epoch || !worthReturning(current)) {return;}
    await releaseLease(deps, current);
    if (leases.get(cacheKey) === current && current.remaining <= 0) {
      leases.delete(cacheKey);
      remoteHits.delete(cacheKey);
    }
  })());
}
export async function clearLease(deps: Deps, hash: string): Promise<void> {
  const prefix = `user:${hash}:`;
  const owned: Array<[string, Lease]> = [];
  for (const [key, lease] of leases) {
    if (key.startsWith(prefix)) {owned.push([key, lease]);}
  }
  for (const [key, lease] of owned) {
    await releaseLease(deps, lease);
    leases.delete(key);
    remoteHits.delete(key);
  }
}

export function spendLease(cacheKey: string, nowMs: number, deps: Deps): void {
  const lease = leases.get(cacheKey);
  if (!lease || lease.remaining <= 0) {return;}
  lease.remaining -= 1;
  lease.expiresAt = nowMs + LEASE_TTL_MS;
  if (lease.remaining === 0) {
    lease.spent = true;
    return;
  }
  armRelease(deps, cacheKey);
}
export function nextBatch(lease: Lease | undefined, nowMs: number, release: number): number {
  if (!lease || release > 0) {return 1;}
  if (lease.spent && lease.remaining <= 0 && nowMs < lease.expiresAt) {
    return Math.min(MAX_LEASE, Math.max(1, lease.size) * 2);
  }
  return 1;
}
