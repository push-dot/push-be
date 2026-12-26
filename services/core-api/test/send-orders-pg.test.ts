// A send to a chat, with something changing under it. Real routes on a migrated Postgres (BILLING_PG_URL), with the
// queued send path.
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

const chat = async (userId: string, companyId: string | null): Promise<string> => {
  const id = randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id, company_id) VALUES ($1, $2, $3)", [id, userId, companyId]);
  return id;
};

type Send = { user: Person; room: string; key: string; deps?: Parameters<BotsPg["call"]>[4] };
const send = async ({ user, room, key, deps = {} }: Send): Promise<string> => {
  const res = await db!.call(user, "POST", `/conversations/${room}/messages`, { text: "hello" }, deps,
    { env: { QUEUE_BACKEND: "redis" }, headers: { "idempotency-key": key } });
  return [res.status, res.error?.code].filter(Boolean).join(" ");
};

test("a repeat of a send whose chat is deleted before the repeat reads the job is told to try again", skip, async () => {
  const user = await db!.person("FREE");
  const room = await chat(user.id, null);
  const key = randomUUID();
  const inTransaction = db!.pg.transaction!;
  const repeat = await send({ user, room, key, deps: { transaction: async (work) => {
    assert.equal(await send({ user, room, key }), "202");
    try {
      return await inTransaction(work);
    } catch (error) {
      await db!.pg.query("DELETE FROM conversations WHERE id = $1", [room]);
      throw error;
    }
  } } });
  assert.equal(repeat, "409 IDEMPOTENCY_CONFLICT");
});

const member = async (boss: Person): Promise<Person> => {
  const person = await db!.person("FREE");
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [boss.companyId, person.id]);
  return { ...person, companyId: boss.companyId };
};

const room = async () => {
  const boss = await db!.employer("전송 회사", `boss-${randomUUID()}@send.test`);
  await db!.pg.query("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [boss.companyId]);
  return { boss, person: await member(boss), id: await chat(boss.id, boss.companyId!) };
};

const liveJobs = async (userId: string): Promise<number> => Number((await db!.pg.query(
  "SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND status IN ('QUEUED', 'RETRY', 'RUNNING')", [userId])).rows[0].n);

const remove = async (boss: Person, person: Person, on?: Side): Promise<string> =>
  String((await db!.call(boss, "DELETE", `/companies/me/members/${person.id}`, undefined,
    on ? { ...on.deps, query: on.wrap(db!.queryAs(boss)) } : {})).status);

const sendHeld = (made: Awaited<ReturnType<typeof room>>, on: Side) =>
  send({ user: made.person, room: made.id, key: randomUUID(), deps: { ...on.deps, query: on.wrap(db!.queryAs(made.person)) } });

test("a send and the sender's removal, in every order, leave no run of theirs", skip, async (t) => {
  for (const [name, held, free] of [
    ["send held", sendHeld, (made: Awaited<ReturnType<typeof room>>) => remove(made.boss, made.person)],
    ["removal held", (made: Awaited<ReturnType<typeof room>>, on: Side) => remove(made.boss, made.person, on),
      (made: Awaited<ReturnType<typeof room>>) => send({ user: made.person, room: made.id, key: randomUUID() })],
  ] as const) {
    const orders = await everyOrder(db!.pg, room, held, free);
    assert.ok(orders.length > 3);
    for (const { at, statement, held: first, free: second, waited, made } of orders) {
      const line = `${name} before ${at} "${statement}": held ${first}, other ${second}${waited ? " (waited)" : ""}`;
      t.diagnostic(line);
      assert.equal(await liveJobs(made.person.id), 0, line);
      for (const answer of [first, second]) {assert.match(answer, /^(202|204|404 NOT_FOUND)$/, line);}
    }
  }
});

const roomOfThree = async () => { const found = await room(); return { ...found, other: await member(found.boss) }; };

test("another member's send goes through in every order with a removal", skip, async (t) => {
  const orders = await everyOrder(db!.pg, roomOfThree,
    (found, on) => remove(found.boss, found.person, on),
    (found) => send({ user: found.other, room: found.id, key: randomUUID() }));
  for (const { at, statement, held, free, waited, made: found } of orders) {
    const line = `removal before ${at} "${statement}": held ${held}, other member ${free}${waited ? " (waited)" : ""}`;
    t.diagnostic(line);
    assert.deepEqual([held, free, await liveJobs(found.other.id)], ["204", "202", 1], line);
  }
});
