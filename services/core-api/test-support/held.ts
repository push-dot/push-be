import type { Query, QueryResult } from "../src/db.ts";
import type { LivePg } from "../test/parity/pg.ts";

// Everyone waiting on the holder, and everyone waiting on one of them.
const WAITING = `WITH RECURSIVE w AS (
    SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
    UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid)))
  SELECT count(*)::int AS n FROM w`;

/**
 * The routes' own transaction without its lock and statement limits, for the requests given to whileHeld: the first one
 * waits until the last has arrived, and on a slow machine that is longer than 3 seconds.
 */
export const patient = (pg: LivePg): NonNullable<LivePg["transaction"]> => {
  const { transaction } = pg;
  if (!transaction) {throw new Error("this needs a second connection");}
  return (work) => transaction((q) => work((sql, params) => q(sql, sql.includes("'lock_timeout'") ? ["60s", "60s"] : params)));
};

/**
 * Runs `requests` while a second connection holds what `hold` locked or changed, one after the other, each once the one
 * before waits for a lock. Then the holder commits and every request goes on from where it stopped. A request that ends
 * while the holder still holds fails the call at once, with its answer.
 */
export const whileHeld = async <T>(pg: LivePg, hold: (q: Query) => Promise<QueryResult>, requests: Array<() => Promise<T>>): Promise<Array<T>> => {
  const { transaction } = pg;
  if (!transaction) {throw new Error("this needs a second connection");}
  const started: Array<Promise<T>> = [];
  const ended: Array<string> = [];
  await transaction(async (q) => {
    await hold(q);
    const holder = (await q("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    for (const request of requests) {
      const number = started.length + 1;
      const running = request();
      started.push(running);
      running.then(
        (answer) => { ended.push(`request ${number} ended while the lock was held: ${JSON.stringify(answer)?.slice(0, 500)}`); },
        (error: unknown) => { ended.push(`request ${number} failed while the lock was held: ${String(error)}`); },
      );
      const until = Date.now() + 30_000;
      for (;;) {
        const waiting = Number((await pg.query(WAITING, [holder])).rows[0].n);
        if (ended.length > 0) {throw new Error(ended.join("; "));}
        if (waiting >= started.length) {break;}
        if (Date.now() > until) {throw new Error(`request ${number} never waited for a lock (${waiting} of ${started.length} waiting after 30 s)`);}
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
    }
  });
  return Promise.all(started);
};
