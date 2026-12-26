// An application to a posting closed at the same moment is stored or refused with nothing stored. Real Postgres
// (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const close = async (id: string, q: Query = db!.pg.query): Promise<void> => {
  await q("UPDATE job_postings SET status = 'CLOSED', closed_at = now() WHERE id = $1", [id]);
};

/** `action` runs once around the first statement that holds `marker`, on whichever connection sends it. */
const around = (user: Person, when: "before" | "after", marker: string, action: () => Promise<void>): Partial<Deps> => {
  const hooked = (q: Query): Query => async (text, params) => {
    const hit = text.includes(marker);
    if (hit && when === "before") {await action();}
    const result = await q(text, params);
    if (hit && when === "after") {await action();}
    return result;
  };
  return { query: hooked(db!.queryAs(user)), transaction: (work) => db!.pg.transaction!((q) => work(hooked(q))) };
};

const stored = async (user: Person): Promise<number> => Number((await db!.pg.query(
  "SELECT (SELECT count(*) FROM applications WHERE user_id = $1) + (SELECT count(*) FROM jobs WHERE user_id = $1) AS n",
  [user.id])).rows[0].n);

test("applying while the posting closes: stored and visible, or answered as a closed posting with nothing stored", skip, async () => {
  const posting = await db!.posting("closing");
  const late = await db!.person("FREE");
  const refused = await db!.call(late, "POST", `/postings/${posting}/apply`, {},
    around(late, "before", "WITH job AS", () => close(posting)));
  assert.equal(refused.status, 404, JSON.stringify(refused.body));
  assert.equal(await stored(late), 0);

  const second = await db!.posting("closing-after");
  const first = await db!.person("FREE");
  const taken = await db!.call(first, "POST", `/postings/${second}/apply`, {},
    around(first, "after", "WITH job AS", () => close(second)));
  assert.equal(taken.status, 201, JSON.stringify(taken.body));
  assert.equal((await db!.call(first, "GET", `/applications/${String(taken.data.id)}`)).status, 200);

  const third = await db!.posting("closing-open-tx");
  const during = await db!.person("FREE");
  await db!.pg.transaction!(async (q) => {
    await close(third, q);
    const res = await db!.call(during, "POST", `/postings/${third}/apply`, {});
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { rows: [], rowCount: 0 };
  });
  assert.equal(await stored(during), 2);
});
