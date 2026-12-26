// A changed posting deadline and the calendar entries made from it. Real routes on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { whileHeld } from "../test-support/held.ts";
import { everyOrder } from "../test-support/orders.ts";
import type { Side } from "../test-support/orders.ts";
import type { Query } from "../src/db.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown> = []) => (await db!.pg.query(text, params)).rows;

/** A day `days` after today in Korea. */
const day = (days: number): string => new Date(Date.now() + 9 * 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);

const made = async (deadline: string | null = day(10)) => {
  const boss = await db!.employer("일정회사", `${crypto.randomUUID()}@boss.example`);
  const posting = await db!.posting("일정회사");
  await sql("UPDATE job_postings SET company_id = $2, deadline = $3 WHERE id = $1", [posting, boss.companyId, deadline]);
  return { boss, posting };
};

const bookmark = async (user: Person, posting: string): Promise<void> => {
  assert.equal((await db!.call(user, "POST", `/postings/${posting}/bookmark`)).status, 204);
};

const change = async (boss: Person, posting: string, body: { deadline: string | null; expectedRevision?: number }, on?: Side): Promise<number> => {
  const [{ revision }] = await sql("SELECT revision::int AS revision FROM job_postings WHERE id = $1", [posting]);
  return (await db!.call(boss, "PATCH", `/postings/${posting}`, { expectedRevision: revision, ...body },
    on ? { ...on.deps, query: on.wrap(db!.queryAs(boss)) } : {})).status;
};

const entry = async (user: Person, posting: string) => (await sql(
  `SELECT to_char(starts_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD HH24:MI') AS at, extract(epoch FROM ends_at - starts_at)::int AS seconds,
     revision::int AS revision, updated_at, (remind_at AT TIME ZONE 'Asia/Seoul')::date::text AS remind
   FROM calendar_events WHERE user_id = $1 AND posting_id = $2`, [user.id, posting]))[0];

const remind = async (user: Person, days: number): Promise<void> => {
  await sql("UPDATE calendar_events SET remind_at = ($2::date + time '09:00') AT TIME ZONE 'Asia/Seoul' WHERE user_id = $1", [user.id, day(days)]);
};

test("untouched entries follow the new day, a moved one and another posting's stay", skip, async () => {
  const { boss, posting } = await made();
  const other = await made();
  const saved = await db!.person("PRO");
  const applied = await db!.person("PRO");
  const moved = await db!.person("PRO");
  await bookmark(saved, posting);
  await bookmark(saved, other.posting);
  await bookmark(moved, posting);
  assert.equal((await db!.call(applied, "POST", `/postings/${posting}/apply`, {})).status, 201);
  await remind(saved, 8);
  await sql("UPDATE calendar_events SET starts_at = starts_at - interval '1 day' WHERE user_id = $1", [moved.id]);
  const hand = await entry(moved, posting);
  const elsewhere = await entry(saved, other.posting);
  const people = [saved.id, applied.id, moved.id];
  const rows = async () => (await sql(
    `SELECT (SELECT count(*) FROM notifications WHERE user_id = ANY($1::uuid[]))::int AS notices,
       (SELECT count(*) FROM ai_jobs WHERE user_id = ANY($1::uuid[]))::int AS jobs`, [people]))[0];
  const before_ = await rows();

  assert.equal(await change(boss, posting, { deadline: day(13) }), 200);

  for (const user of [saved, applied]) {
    const now = await entry(user, posting);
    assert.deepEqual([now.at, now.seconds, now.revision], [`${day(13)} 23:59`, 60, 2]);
  }
  assert.equal((await entry(saved, posting)).remind, day(11), "the reminder moved by the same three days");
  assert.equal((await entry(applied, posting)).remind, null);
  assert.deepEqual(await entry(moved, posting), hand);
  assert.deepEqual(await entry(saved, other.posting), elsewhere);
  assert.deepEqual(await rows(), before_);
});

test("a reminder that would land in the past is removed", skip, async () => {
  const { boss, posting } = await made();
  const user = await db!.person("PRO");
  await bookmark(user, posting);
  await remind(user, 3);
  assert.equal(await change(boss, posting, { deadline: day(5) }), 200);
  const now = await entry(user, posting);
  assert.deepEqual([now.at, now.remind], [`${day(5)} 23:59`, null]);
});

test("the same day, a revision conflict, no deadline and closing leave the entry as it is", skip, async () => {
  const { boss, posting } = await made();
  const user = await db!.person("PRO");
  await bookmark(user, posting);
  const first = await entry(user, posting);

  assert.equal(await change(boss, posting, { deadline: day(10) }), 200);
  assert.deepEqual(await entry(user, posting), first, "the same day");
  assert.equal(await change(boss, posting, { deadline: day(20), expectedRevision: 1 }), 409);
  assert.deepEqual(await entry(user, posting), first, "a revision conflict");
  assert.equal(await change(boss, posting, { deadline: null }), 200);
  assert.deepEqual(await entry(user, posting), first, "no deadline");
  const [{ revision }] = await sql("SELECT revision::int AS revision FROM job_postings WHERE id = $1", [posting]);
  assert.equal((await db!.call(boss, "POST", `/postings/${posting}/close`, { expectedRevision: revision })).status, 200);
  assert.deepEqual(await entry(user, posting), first, "closed");
});

test("a posting that gets its first deadline adds no entry", skip, async () => {
  const { boss, posting } = await made(null);
  const user = await db!.person("PRO");
  await bookmark(user, posting);
  assert.equal(await change(boss, posting, { deadline: day(5) }), 200);
  assert.equal(await entry(user, posting), undefined);
});

type Made = Awaited<ReturnType<typeof made>> & { user: Person };
const prepare = async (): Promise<Made> => ({ ...await made(), user: await db!.person("PRO") });

const saves = {
  bookmark: { path: "bookmark", ready: async (): Promise<void> => {} },
  apply: { path: "apply", ready: async (): Promise<void> => {} },
  // A bookmark taken back from the bin makes the entry again.
  restore: {
    path: "restore",
    ready: async ({ user, posting }: Made): Promise<void> => {
      await bookmark(user, posting);
      assert.equal((await db!.call(user, "DELETE", `/materials/posting/${posting}`)).status, 204);
    },
  },
};

const save = async (which: keyof typeof saves, { user, posting }: Made, query?: Query, on?: Side): Promise<number> => {
  const path = which === "restore" ? `/materials/posting/${posting}/restore` : `/postings/${posting}/${saves[which].path}`;
  // A given query takes the route's transactions too, so its statements stay in the caller's.
  const extra = query ? { query, transaction: <T,>(work: (q: Query) => Promise<T>) => work(query) }
    : on ? { ...on.deps, query: on.wrap(db!.queryAs(user)) } : {};
  return (await db!.call(user, "POST", path, which === "apply" ? {} : undefined, extra)).status;
};

const newDay = async ({ user, posting }: Made, line: string): Promise<void> => {
  assert.equal((await entry(user, posting))?.at, `${day(13)} 23:59`, line);
};

const postpone = (m: Made, on?: Side): Promise<number> => change(m.boss, m.posting, { deadline: day(13) }, on);

for (const which of ["bookmark", "apply", "restore"] as const) {
  const ready = async (): Promise<Made> => {
    const one = await prepare();
    await saves[which].ready(one);
    return one;
  };

  test(`${which} beside a deadline change, in every order, ends on the new day`, skip, async () => {
    const saveHeld = await everyOrder(db!.pg, ready, (m, on) => save(which, m, undefined, on), postpone);
    const changeHeld = await everyOrder(db!.pg, ready, postpone, (m, on) => save(which, m, undefined, on));
    for (const order of [...saveHeld, ...changeHeld]) {
      assert.deepEqual(order.errors, [], order.statement);
      await newDay(order.made, order.statement);
    }
  });

  // The orders above stop between statements. Here the save has written and not yet committed when the change arrives.
  test(`a deadline change that waits for a ${which} in progress moves its entry`, skip, async () => {
    const m = await ready();
    const statuses = await whileHeld(db!.pg, async (q) => {
      const own = db!.queryAs(m.user);
      await save(which, m, (text, params) => (text.includes("calendar_events") ? q(text, params) : own(text, params)));
      return { rows: [], rowCount: 0 };
    }, [() => change(m.boss, m.posting, { deadline: day(13) })]);
    assert.deepEqual(statuses, [200]);
    await newDay(m, which);
  });
}

const failing = (q: Query): Query => async (text, params) => {
  if (text.startsWith("UPDATE calendar_events")) {throw new Error("calendar down");}
  return q(text, params);
};

test("when the entries cannot be written, the posting keeps its old day", skip, async () => {
  const { boss, posting } = await made();
  const own = db!.queryAs(boss);
  const res = await db!.call(boss, "PATCH", `/postings/${posting}`, { expectedRevision: 1, deadline: day(13) },
    { query: failing(own), transaction: (work) => db!.pg.transaction!((q) => work(failing(q))) });
  assert.equal(res.status, 500);
  const [row] = await sql("SELECT deadline::text AS day, revision::int AS revision FROM job_postings WHERE id = $1", [posting]);
  assert.deepEqual([row.day, row.revision], [day(10), 1]);
});
