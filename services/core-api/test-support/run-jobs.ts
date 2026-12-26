import type { LivePg } from "../test/parity/pg.ts";

/**
 * The hourly run jobs read every run of the database, so test files that call them take turns on the shared one.
 * Waits for its turn, and answers the function that ends it.
 */
export const turnForRunJobs = (pg: LivePg): Promise<() => Promise<void>> => new Promise((resolve, reject) => {
  const { transaction } = pg;
  if (!transaction) {throw new Error("this needs a second connection");}
  const held: Promise<void> = transaction(async (q) => {
    await q("SELECT pg_advisory_xact_lock(hashtextextended('test: run jobs', 0))");
    await new Promise<void>((over) => {
      resolve(async () => {
        over();
        await held;
      });
    });
  });
  held.catch(reject);
});
