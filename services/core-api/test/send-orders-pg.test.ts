// A send to a chat, with something changing under it. Real routes on a migrated Postgres (BILLING_PG_URL), with the
// queued send path.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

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
