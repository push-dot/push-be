// Two sends of one person that meet at the credits: the monthly grant and a balance that covers one. Every order, on a
// migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { leastMicro } from "../src/jobs/config.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Made = { user: Person; room: string };
const person = (plan: string) => async (): Promise<Made> => {
  const user = await db!.person(plan);
  const room = randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", [room, user.id]);
  return { user, room };
};

const send = async (made: Made, on: Side): Promise<string> => {
  const res = await db!.call(made.user, "POST", `/conversations/${made.room}/messages`, { text: "hello" },
    { ...on.deps, query: on.wrap(db!.queryAs(made.user)) }, { env: { QUEUE_BACKEND: "redis" } });
  return [res.status, res.error?.code].filter(Boolean).join(" ");
};

const money = async (made: Made) => {
  const ledger = (await db!.pg.query("SELECT type, amount_micro_credits, balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq", [made.user.id])).rows;
  const holds = (await db!.pg.query("SELECT amount_micro FROM credit_reservations WHERE user_id = $1 AND status = 'RESERVED'", [made.user.id])).rows;
  return {
    rows: ledger.length,
    balance: Number(ledger.at(-1)?.balance_after ?? 0),
    sum: ledger.reduce((all, row) => all + Number(row.amount_micro_credits), 0),
    holds: holds.length,
    held: holds.reduce((all, row) => all + Number(row.amount_micro), 0),
    jobs: Number((await db!.pg.query("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1", [made.user.id])).rows[0].n),
  };
};

const orders = async (
  note: (line: string) => void, prepare: () => Promise<Made>, check: (answers: Array<string>, left: Awaited<ReturnType<typeof money>>, line: string) => void,
): Promise<void> => {
  const all = await everyOrder(db!.pg, prepare, send, send);
  assert.ok(all.length > 3);
  for (const { at, statement, held, free, errors, made } of all) {
    const left = await money(made);
    const line = `held before ${at} "${statement}": held ${held}, other ${free}, ${JSON.stringify(left)}; ${errors.join(" | ")}`;
    note(line);
    assert.equal(left.balance, left.sum, line);
    check([held, free].sort((a, b) => a.localeCompare(b)), left, line);
  }
};

test("two first sends of a month, in every order, book one monthly grant", skip, async (t) => {
  await orders((line) => t.diagnostic(line), person("PRO"), (answers, left, line) => {
    assert.deepEqual([answers, left.rows, left.holds, left.jobs], [["202", "202"], 1, 2, 2], line);
  });
});

test("two sends when the balance covers one, in every order, take one", skip, async (t) => {
  const least = leastMicro("chat", "PRO");
  const tight = async () => {
    const made = await person("PRO")();
    // This month's grant is booked, then all of it but one hold is used.
    assert.equal(await send(made, { deps: {}, wrap: (q) => q }), "202");
    await db!.pg.query("UPDATE ai_jobs SET status = 'CANCELLED' WHERE user_id = $1", [made.user.id]);
    await db!.pg.query("DELETE FROM credit_reservations WHERE user_id = $1", [made.user.id]);
    await db!.pg.query("DELETE FROM ai_jobs WHERE user_id = $1", [made.user.id]);
    const { balance } = await money(made);
    await db!.pg.query("INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at) VALUES ($1::uuid, $2, 'USAGE', $3, $4, $1::text, now())",
      [randomUUID(), made.user.id, (least - BigInt(balance)).toString(), least.toString()]);
    return made;
  };
  await orders((line) => t.diagnostic(line), tight, (answers, left, line) => {
    assert.deepEqual([left.holds, left.jobs, answers.filter((answer) => answer === "202").length], [1, 1, 1], line);
    assert.ok(left.held <= left.balance, line);
    assert.ok(answers.every((answer) => answer === "202" || /^402 /.test(answer)), line);
  });
});
