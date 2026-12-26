// Offers and applications answered from two places at once. Every order, on a migrated Postgres (BILLING_PG_URL).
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

const said = (res: { status: number; error?: { code: string } }): string => [res.status, res.error?.code].filter(Boolean).join(" ");
const call = (user: Person, method: string, path: string, body: unknown, on: Side) =>
  db!.call(user, method, path, body, { ...on.deps, query: on.wrap(db!.queryAs(user)) }).then(said);
const count = async (sql: string, id: string) => Number((await db!.pg.query(sql, [id])).rows[0].n);

type Act<C> = (made: C, on: Side) => Promise<string>;

// Each side is held in turn. `check` answers what is wrong with the two answers and the rows.
const orders = async <C>(
  note: (line: string) => void, prepare: () => Promise<C>, one: Act<C>, two: Act<C>,
  check: (first: string, second: string, made: C) => Promise<boolean>,
): Promise<Array<string>> => {
  const wrong: Array<string> = [];
  for (const heldOne of [true, false]) {
    for (const { at, statement, held, free, errors, made } of await everyOrder(db!.pg, prepare, heldOne ? one : two, heldOne ? two : one)) {
      const [first, second] = heldOne ? [held, free] : [free, held];
      const line = `${heldOne ? "first" : "second"} held before ${at} "${statement}": first ${first}, second ${second}; ${errors.join(" | ")}`;
      note(line);
      if (first.startsWith("5") || second.startsWith("5") || !(await check(first, second, made))) {wrong.push(line);}
    }
  }
  return wrong;
};

type Offer = { to: Person; id: string };
const offered = async (): Promise<Offer> => {
  const sender = await db!.employer("제안 회사", `offer-${randomUUID()}@order.test`);
  const to = await db!.person("FREE");
  const id = randomUUID();
  await db!.pg.query("INSERT INTO offers (id, sender_id, profile_user_id, message, status) VALUES ($1, $2, $3, 'join', 'SENT')", [id, sender.id, to.id]);
  return { to, id };
};
const accept: Act<Offer> = (made, on) => call(made.to, "POST", `/me/offers/${made.id}/accept`, { reply: "yes" }, on);
const decline: Act<Offer> = (made, on) => call(made.to, "POST", `/me/offers/${made.id}/decline`, {}, on);
const archive: Act<Offer> = (made, on) => call(made.to, "POST", `/me/offers/${made.id}/archive`, {}, on);
const offerRows = async (made: Offer) => ({
  status: String((await db!.pg.query("SELECT status FROM offers WHERE id = $1", [made.id])).rows[0].status),
  replies: await count("SELECT count(*)::int AS n FROM offer_messages WHERE offer_id = $1", made.id),
  archives: await count("SELECT count(*)::int AS n FROM offer_archives WHERE offer_id = $1", made.id),
});

test("an offer accepted beside archiving it, in every order, is accepted and archived", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), offered, accept, archive, async (accepted, archived, made) => {
    const rows = await offerRows(made);
    return accepted === "200" && archived === "200" && rows.status === "ACCEPTED" && rows.replies === 1 && rows.archives === 1;
  }), []);
});

for (const [name, other] of [["a second accept", accept], ["a decline", decline]] as const) {
  test(`an offer accepted beside ${name}, in every order, is decided once`, skip, async (t) => {
    assert.deepEqual(await orders((line) => t.diagnostic(line), offered, accept, other, async (first, second, made) => {
      const rows = await offerRows(made);
      const accepted = first === "200" || other === accept && second === "200";
      return [first, second].filter((answer) => answer === "200").length === 1 && [first, second].includes("409 CONFLICT")
        && rows.status === (accepted ? "ACCEPTED" : "DECLINED") && rows.replies === (accepted ? 1 : 0);
    }), []);
  });
}

type Applied = { user: Person; boss: Person; posting: string; id: string };
const applied = async (): Promise<Applied> => {
  const boss = await db!.employer("지원 회사", `apply-${randomUUID()}@order.test`);
  const user = await db!.person("FREE");
  const posting = randomUUID();
  await db!.pg.query(
    "INSERT INTO job_postings (id, company_id, company, title, job_category, career_min, location, employment_type, description, status) VALUES ($1, $2, '지원 회사', 'Backend', 'dev', 0, 'Seoul', 'full_time', 'd', 'OPEN')",
    [posting, boss.companyId]);
  const res = await db!.call(user, "POST", `/postings/${posting}/apply`, {});
  assert.equal(res.status, 201);
  return { user, boss, posting, id: String(res.data.id) };
};
const withdraw: Act<Applied> = (made, on) => call(made.user, "PATCH", `/applications/${made.id}`, { stage: "WITHDRAWN", expectedRevision: 1 }, on);
const applyAgain: Act<Applied> = (made, on) => call(made.user, "POST", `/postings/${made.posting}/apply`, {}, on);
const moveOn: Act<Applied> = (made, on) => call(made.boss, "PATCH", `/postings/${made.posting}/applicants/${made.id}`, { stage: "INTERVIEW" }, on);
const applications = async (made: Applied) => ({
  stages: (await db!.pg.query("SELECT stage FROM applications WHERE user_id = $1", [made.user.id])).rows.map((row) => String(row.stage)).join(),
});

test("applying again beside withdrawing, in every order, keeps one withdrawn application", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), applied, withdraw, applyAgain, async (withdrawn, again, made) =>
    withdrawn === "200" && ["201", "409 APPLICATION_WITHDRAWN"].includes(again) && (await applications(made)).stages === "WITHDRAWN"), []);
});

test("a stage change beside withdrawing, in every order, never takes a withdrawal back", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), applied, withdraw, moveOn, async (withdrawn, moved, made) => {
    const { stages } = await applications(made);
    // The applicant's write carries the revision it read, so it loses to a stage change that came first.
    return withdrawn === "200"
      ? stages === "WITHDRAWN" && ["200", "409 INVALID_TRANSITION"].includes(moved)
      : withdrawn === "409 REVISION_CONFLICT" && moved === "200" && stages === "INTERVIEW";
  }), []);
});
