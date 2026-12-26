// Two requests to apply, or one and a change under it, in every order. Real routes on a migrated Postgres
// (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Made = { user: Person; posting: string; keys: ReadonlyArray<string> };

const prepare = (keys: () => ReadonlyArray<string>) => async (): Promise<Made> =>
  ({ user: await db!.person("FREE"), posting: await db!.posting("순서회사"), keys: keys() });

const apply = async (made: Made, which: number, on: Side): Promise<string> => {
  const res = await db!.call(made.user, "POST", `/postings/${made.posting}/apply`, {}, { ...on.deps, query: on.wrap(db!.queryAs(made.user, false, true)) },
    { headers: { "idempotency-key": made.keys[which] }, realKeys: true });
  return [res.status, res.error?.code, res.data.id].filter(Boolean).join(" ");
};

const applications = async (made: Made): Promise<number> =>
  Number((await db!.pg.query("SELECT count(*)::int AS n FROM applications WHERE user_id = $1", [made.user.id])).rows[0].n);

const run = async (
  note: (line: string) => void, keys: () => ReadonlyArray<string>,
  free: (made: Made, on: Side) => Promise<string>, check: (held: string, other: string, count: number, line: string) => void,
): Promise<void> => {
  const orders = await everyOrder(db!.pg, prepare(keys), (made, on) => apply(made, 0, on), free);
  assert.ok(orders.length > 3);
  for (const { at, statement, held, free: other, waited, errors, made } of orders) {
    const line = `held before ${at} "${statement}": held ${held}, other ${other}${waited ? " (waited)" : ""}; server: ${errors.join(" | ") || "no error"}`;
    note(line);
    check(held, other, await applications(made), line);
  }
};

const twoKeys = (): ReadonlyArray<string> => [randomUUID(), randomUUID()];
const applied = /^201 \S+$/;

for (const [name, keys] of [["two keys", twoKeys], ["the same key", () => { const key = randomUUID(); return [key, key]; }]] as const) {
  test(`applying twice with ${name}: every order makes one application and answers no server error`, skip, async (t) => {
    await run((line) => t.diagnostic(line), keys, (made, on) => apply(made, 1, on), (held, other, count, line) => {
      assert.equal(count, 1, line);
      const ids = new Set([held, other].filter((answer) => applied.test(answer)));
      assert.equal(ids.size, 1, line);
      for (const answer of [held, other]) {assert.match(answer, /^201 \S+$|^409 IDEMPOTENCY_CONFLICT$|^429 RATE_LIMITED$/, line);}
    });
  });
}

test("applying while another apply is rolled back: no server error and at most one application", skip, async (t) => {
  await run((line) => t.diagnostic(line), () => { const key = randomUUID(); return [key, key]; }, async (made, on) => {
    const { transaction } = on.deps;
    return apply(made, 1, { ...on, deps: { ...on.deps, transaction: (work) => transaction!(async (q) => {
      await work(q);
      throw new Error("rolled back");
    }) } });
  }, (held, _other, count, line) => {
    assert.match(held, /^201 \S+$|^409 IDEMPOTENCY_CONFLICT$/, line);
    assert.ok(count <= 1, line);
  });
});

test("applying while the posting is deleted: 201 or a clear refusal", skip, async (t) => {
  await run((line) => t.diagnostic(line), twoKeys, async (made) => {
    await db!.pg.query("DELETE FROM job_postings WHERE id = $1", [made.posting]);
    return "deleted";
  }, (held, _other, count, line) => {
    assert.match(held, /^201 \S+$|^404 NOT_FOUND$/, line);
    assert.ok(count <= 1, line);
  });
});

test("a repeat whose first try fails before the repeat has read it is told to try again", skip, async () => {
  const key = randomUUID();
  const made = await prepare(() => [key, key])();
  const gate = { reach: (): void => {}, release: (): void => {} };
  const reached = new Promise<void>((resolve) => { gate.reach = resolve; });
  const released = new Promise<void>((resolve) => { gate.release = resolve; });
  const queryAs = db!.queryAs(made.user, false, true);
  const send = (query: typeof queryAs) => db!.call(made.user, "POST", `/postings/${made.posting}/apply`, {}, { query, transaction: (work) => db!.pg.transaction!((q) => work((sql, params) => (sql.includes("WITH job AS") ? query(sql, params) : q(sql, params)))) },
    { headers: { "idempotency-key": key }, realKeys: true });

  const first = send(async (sql, params) => {
    if (!sql.includes("WITH job AS")) {return queryAs(sql, params);}
    gate.reach();
    await released;
    throw new Error("the first try fails");
  });
  const second = reached.then(() => send(async (sql, params) => {
    if (sql.startsWith("SELECT id, request_hash")) {
      gate.release();
      await first;
    }
    return queryAs(sql, params);
  }));

  assert.equal((await first).status, 500);
  const repeat = await second;
  assert.deepEqual([repeat.status, repeat.error?.code], [409, "IDEMPOTENCY_CONFLICT"]);
});

test("an application that was stored is answered 201 while the AI provider is blocked", skip, async () => {
  const made = await prepare(twoKeys)();
  const queryAs = db!.queryAs(made.user, false, true);
  const res = await db!.call(made.user, "POST", `/postings/${made.posting}/apply`, {}, {
    query: async (sql, params) => (sql.includes("FROM provider_blocks") ? { rows: [{ cause: "CREDIT" }], rowCount: 1 } : queryAs(sql, params)),
  }, { headers: { "idempotency-key": made.keys[0] }, realKeys: true });
  const jobs = (await db!.pg.query("SELECT status FROM ai_jobs WHERE user_id = $1 AND type = 'ingest'", [made.user.id])).rows;
  assert.deepEqual([res.status, await applications(made), jobs.map((job) => job.status)], [201, 1, ["QUEUED"]]);
});
