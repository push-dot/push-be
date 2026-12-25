import type { Query, QueryResult } from "../src/db.ts";
import type { LivePg } from "../test/parity/pg.ts";

// Everyone waiting on the holder, and everyone waiting on one of them.
const WAITING = `WITH RECURSIVE w AS (
    SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
    UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid)))
  SELECT count(*)::int AS n FROM w`;

/**
 * Runs `requests` while a second connection holds what `hold` locked or changed, one after the other, each once the one
 * before waits for a lock. Then the holder commits and every request goes on from where it stopped.
 */
export const whileHeld = async <T>(pg: LivePg, hold: (q: Query) => Promise<QueryResult>, requests: Array<() => Promise<T>>): Promise<Array<T>> => {
  const { transaction } = pg;
  if (!transaction) {throw new Error("this needs a second connection");}
  const started: Array<Promise<T>> = [];
  await transaction(async (q) => {
    await hold(q);
    const holder = (await q("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    for (const request of requests) {
      started.push(request());
      for (let tries = 0; Number((await pg.query(WAITING, [holder])).rows[0].n) < started.length; tries += 1) {
        if (tries === 500) {throw new Error(`request ${started.length} never waited for a lock`);}
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
    }
  });
  return Promise.all(started);
};
