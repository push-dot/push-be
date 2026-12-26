// A card answered while something else happens to its chat. Every order, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { CANCEL_SQL } from "../../gateway/src/routes/conversation-stream.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import { everyOrder } from "../test-support/orders.ts";
import { stopBefore } from "../test-support/stop.ts";
import type { Side } from "../test-support/orders.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Made = { user: Person; room: string; card: string; asked: string };
const prepare = async (): Promise<Made> => {
  const user = await db!.person("PRO");
  const [room, card, asked] = [randomUUID(), randomUUID(), randomUUID()];
  await db!.pg.query("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", [room, user.id]);
  await db!.pg.query("INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id) VALUES ($1, 'chat', 'q:chat', $2, 'DONE', 3, '{}', $3)",
    [asked, user.id, room]);
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, conversation_id, job_id, target_id, payload_hash, kind, status, options) VALUES ($1, $2, $3, $4, $1::uuid, 'h', 'TOOL_ACTION', 'PENDING', '[{\"id\":\"approve\",\"label\":\"ok\"}]')",
    [card, user.id, room, asked]);
  return { user, room, card, asked };
};

const said = (res: { status: number; error?: { code: string } }): string => [res.status, res.error?.code].filter(Boolean).join(" ");
const as = (made: Made, on: Side) => ({ ...on.deps, query: on.wrap(db!.queryAs(made.user)) });
const env = { env: { QUEUE_BACKEND: "redis" } };
type Act = (made: Made, on: Side) => Promise<string>;
const confirm: Act = async (made, on) =>
  said(await db!.call(made.user, "POST", `/conversations/${made.room}/approvals/${made.card}`, { optionId: "approve" }, as(made, on), env));
const send: Act = async (made, on) =>
  said(await db!.call(made.user, "POST", `/conversations/${made.room}/messages`, { text: "hello" }, as(made, on), env));
const remove: Act = async (made, on) => said(await db!.call(made.user, "DELETE", `/conversations/${made.room}`, undefined, as(made, on), env));
// The gateway's stop button: one statement.
const stop: Act = async (made, on) => {
  const [row] = (await on.wrap(db!.pg.query)(CANCEL_SQL, [made.room, made.user.id, null])).rows;
  return row?.job_id ? "stopped" : "no run";
};

const left = async (made: Made) => {
  const count = async (sql: string, params: Array<unknown>) => Number((await db!.pg.query(sql, params)).rows[0].n);
  return {
    card: String((await db!.pg.query("SELECT status FROM approvals WHERE id = $1", [made.card])).rows[0]?.status ?? "gone"),
    resumes: await count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND payload ? 'resume'", [made.user.id]),
    live: await count("SELECT count(*)::int AS n FROM ai_jobs WHERE user_id = $1 AND payload ? 'resume' AND status IN ('QUEUED', 'RETRY', 'RUNNING')", [made.user.id]),
    holds: await count("SELECT count(*)::int AS n FROM credit_reservations r JOIN ai_jobs j ON j.id = r.job_id WHERE j.user_id = $1 AND j.payload ? 'resume'", [made.user.id]),
  };
};
type Left = Awaited<ReturnType<typeof left>>;

// Each side is held in turn. `check` answers what is wrong with the two answers and the rows.
const orders = async (
  note: (line: string) => void, name: string, other: Act, check: (answered: string, beside: string, rows: Left) => boolean,
): Promise<Array<string>> => {
  const wrong: Array<string> = [];
  for (const heldConfirm of [true, false]) {
    for (const { at, statement, held, free, errors, made } of await everyOrder(db!.pg, prepare, heldConfirm ? confirm : other, heldConfirm ? other : confirm)) {
      const [answered, beside] = heldConfirm ? [held, free] : [free, held];
      const rows = await left(made);
      const line = `${heldConfirm ? "confirm" : name} held before ${at} "${statement}": confirm ${answered}, ${name} ${beside}, ${JSON.stringify(rows)}; ${errors.join(" | ")}`;
      note(line);
      if (answered.startsWith("5") || beside.startsWith("5") || !check(answered, beside, rows)) {wrong.push(line);}
    }
  }
  return wrong;
};

// An answered card has one resume job; a card that was not answered has none.
const oneResume = (answered: string, rows: Left): boolean =>
  (answered === "202" ? rows.card === "APPROVED" && rows.resumes === 1 : answered === "409 APPROVAL_ALREADY_RESOLVED" && rows.resumes === 0);

test("a card confirmed twice, in every order, resumes once", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "second confirm", confirm, (first, second, rows) =>
    rows.card === "APPROVED" && rows.resumes === 1 && rows.holds === 1 && [first, second].sort((a, b) => a.localeCompare(b)).join() === "202,409 APPROVAL_ALREADY_RESOLVED"), []);
});

test("a card confirmed beside a new message, in every order, is resumed or replaced", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "send", send, (answered, sent, rows) =>
    sent === "202" && (oneResume(answered, rows) || (answered === "409 APPROVAL_ALREADY_RESOLVED" && rows.card === "REJECTED"))), []);
});

test("a card confirmed beside stop, in every order, leaves no live run that was stopped", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "stop", stop, (answered, stopped, rows) =>
    oneResume(answered, rows) && rows.live === (stopped === "stopped" ? 0 : 1)), []);
});

test("a card confirmed beside deleting its chat, in every order, leaves no run of it", skip, async (t) => {
  assert.deepEqual(await orders((line) => t.diagnostic(line), "delete", remove, (answered, removed, rows) =>
    removed === "204" && ["202", "404 NOT_FOUND", "409 APPROVAL_ALREADY_RESOLVED"].includes(answered) && rows.resumes + rows.holds === 0), []);
});

test("a stop between the answer and its resume job leaves the card to be answered again", skip, async () => {
  const made = await prepare();
  const tap = (extra: Parameters<BotsPg["call"]>[4]) =>
    db!.call(made.user, "POST", `/conversations/${made.room}/approvals/${made.card}`, { optionId: "approve" }, extra, env);
  const stopped = await tap({ ...stopBefore("INSERT INTO ai_jobs", db!.queryAs(made.user), db!.pg.transaction!), capture: () => {} });
  assert.equal(stopped.status, 500);
  assert.deepEqual(await left(made), { card: "PENDING", resumes: 0, live: 0, holds: 0 });
  assert.equal((await tap({})).status, 202);
  assert.deepEqual(await left(made), { card: "APPROVED", resumes: 1, live: 1, holds: 1 });
});
