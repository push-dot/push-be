// A member who is removed, or whose company is closing, stops their runs in that company's chats. Real routes on a
// migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { if (db) {await db.close();} });

const join = async (companyId: string, role = "MEMBER"): Promise<Person> => {
  const person = await db!.person("FREE");
  await db!.pg.query("INSERT INTO company_members (company_id, user_id, role) VALUES ($1, $2, $3)", [companyId, person.id, role]);
  return { ...person, companyId };
};

const chat = async (userId: string, companyId: string | null): Promise<string> => {
  const id = randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id, company_id) VALUES ($1, $2, $3)", [id, userId, companyId]);
  return id;
};

const job = async (userId: string, conversationId: string, status: string): Promise<string> => {
  const id = randomUUID();
  await db!.pg.query(
    "INSERT INTO ai_jobs (id, type, queue, user_id, conversation_id, status, max_attempts, payload) VALUES ($1, 'employer_ai', 'q:agent', $2, $3, $4, 3, '{}')",
    [id, userId, conversationId, status]);
  return id;
};

const statuses = async (ids: ReadonlyArray<string>): Promise<Array<string>> => {
  const rows = await db!.pg.query("SELECT id, status FROM ai_jobs WHERE id = ANY($1::uuid[])", [ids]);
  return ids.map((id) => String(rows.rows.find((row) => row.id === id)?.status));
};

const ends = async (jobId: string): Promise<Array<string>> =>
  (await db!.pg.query("SELECT type FROM chat_events WHERE job_id = $1 ORDER BY id", [jobId])).rows.map((row) => String(row.type));

test("removing a member stops their runs in the company's chats, and nothing else", skip, async () => {
  const boss = await db!.employer("해고 회사", `boss-${randomUUID()}@removal.test`);
  const gone = await join(boss.companyId!);
  const stays = await join(boss.companyId!);
  const elsewhere = await db!.employer("다른 회사", `other-${randomUUID()}@removal.test`);
  const room = await chat(boss.id, boss.companyId!);
  const personal = await chat(gone.id, null);
  const otherRoom = await chat(elsewhere.id, elsewhere.companyId!);
  const stopped = [await job(gone.id, room, "RUNNING"), await job(gone.id, room, "QUEUED"), await job(gone.id, room, "RETRY")];
  const goOn = [await job(stays.id, room, "RUNNING"), await job(gone.id, personal, "RUNNING"), await job(gone.id, otherRoom, "QUEUED")];
  const finished = await job(gone.id, room, "DONE");
  const card = randomUUID();
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, conversation_id, job_id, target_id, payload_hash, kind, status, options) VALUES ($1, $2, $3, $4, $1::uuid, 'h', 'TOOL_ACTION', 'PENDING', '[{\"id\":\"approve\",\"label\":\"ok\"}]')",
    [card, gone.id, room, finished]);

  assert.equal((await db!.call(boss, "DELETE", `/companies/me/members/${gone.id}`)).status, 204);

  assert.deepEqual(await statuses(stopped), ["CANCELLED", "CANCELLED", "CANCELLED"]);
  assert.deepEqual(await Promise.all(stopped.map(ends)), [["cancelled"], ["cancelled"], ["cancelled"]]);
  assert.deepEqual(await statuses(goOn), ["RUNNING", "RUNNING", "QUEUED"]);
  assert.deepEqual(await statuses([finished]), ["DONE"]);
  // Their card stays for the members who are left; they cannot answer it.
  const answer = await db!.call({ ...gone, companyId: undefined }, "POST", `/conversations/${room}/approvals/${card}`, { optionId: "approve" });
  assert.equal(answer.status, 404);
  assert.equal((await db!.pg.query("SELECT status FROM approvals WHERE id = $1", [card])).rows[0].status, "PENDING");
});

test("deleting the account of a company's only member stops their runs in its chats and in their own", skip, async () => {
  const boss = await db!.employer("닫는 회사", `closing-${randomUUID()}@removal.test`);
  const room = await chat(boss.id, boss.companyId!);
  const own = await chat(boss.id, null);
  const inCompany = await job(boss.id, room, "RUNNING");
  const personal = await job(boss.id, own, "RUNNING");

  const res = await db!.call(boss, "DELETE", "/me");

  assert.equal(res.status, 204, res.error?.code);
  assert.deepEqual(await statuses([inCompany, personal]), ["CANCELLED", "CANCELLED"]);
});
