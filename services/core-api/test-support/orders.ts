import type { Query, Transaction } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import type { LivePg } from "../test/parity/pg.ts";

/** `wrap` puts the hold on a query of the test's own, such as one that fakes the sign-in. */
export type Side = { deps: Partial<Deps>; wrap: (q: Query) => Query };
export type Order<H, F> = { at: number; statement: string; held: H; free: F; waited: boolean; errors: Array<string> };

const BLOCKED_MS = 1000;

const side = (pg: LivePg, errors: Array<string>, before: (sql: string) => Promise<void>): Side => {
  const { transaction } = pg;
  if (!transaction) {throw new Error("this needs a second connection");}
  const wrap = (q: Query): Query => async (sql, params) => {
    await before(sql);
    // A held request keeps its locks far longer than the routes' own limit.
    return q(sql, sql.includes("'lock_timeout'") ? ["60s", "60s"] : params);
  };
  const wrapped: Transaction = (work) => transaction((q) => work(wrap(q)));
  return { wrap, deps: { query: wrap(pg.query), transaction: wrapped, capture: (error: unknown) => { errors.push(String(error)); } } };
};

/**
 * Every order of two requests: `held` stops before its first statement, its second, and so on to its last, while `free`
 * runs as far as it can. When `free` waits for a lock that `held` has, `held` goes on. `prepare` makes new rows each time.
 */
export const everyOrder = async <C, H, F>(
  pg: LivePg, prepare: () => Promise<C>, held: (made: C, on: Side) => Promise<H>, free: (made: C, on: Side) => Promise<F>,
): Promise<Array<Order<H, F> & { made: C }>> => {
  const orders: Array<Order<H, F> & { made: C }> = [];
  for (let at = 0; ; at++) {
    const made = await prepare();
    const errors: Array<string> = [];
    const gate = { count: 0, statement: "", reach: (): void => {}, release: (): void => {} };
    const reached = new Promise<boolean>((resolve) => { gate.reach = () => { resolve(true); }; });
    const released = new Promise<void>((resolve) => { gate.release = resolve; });
    const first = held(made, side(pg, errors, async (sql) => {
      if (gate.count++ !== at) {return;}
      gate.statement = sql.replaceAll(/\s+/g, " ").slice(0, 60);
      gate.reach();
      await released;
    }));
    if (!(await Promise.race([reached, first.then(() => false)]))) {return orders;}
    const second = free(made, side(pg, errors, async () => {}));
    let timer: NodeJS.Timeout | undefined;
    const waited = await Promise.race([
      second.then(() => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(true); }, BLOCKED_MS); }),
    ]);
    clearTimeout(timer);
    gate.release();
    orders.push({ at, statement: gate.statement, held: await first, free: await second, waited, errors, made });
  }
};
