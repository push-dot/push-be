import type { Query, Transaction } from "../src/db.ts";

type Doors = { query: Query; transaction: Transaction };

/** Ends the request once, just before the first statement that holds `marker`: what a stopped worker leaves behind. */
export const stopBefore = (marker: string, query: Query, transaction: Transaction): Doors => {
  let armed = true;
  const wrap = (q: Query): Query => async (sql, params) => {
    if (armed && sql.includes(marker)) {
      armed = false;
      throw new Error(`stopped before ${marker}`);
    }
    return q(sql, params);
  };
  return { query: wrap(query), transaction: (work) => transaction((q) => work(wrap(q))) };
};
