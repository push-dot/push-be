// The archive of a chat and the archive of its evidence are one change (BILLING_PG_URL: a migrated Postgres).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const refusing = (query: Query): Query => (sql, params) => {
  if (sql.startsWith("UPDATE career_evidence")) {throw new Error("evidence write refused");}
  return query(sql, params);
};

test("an archive whose evidence cannot be archived changes nothing, so the person can try again", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const id = crypto.randomUUID();
  await db.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, 't')", [id, user.id]);
  t.mock.method(console, "error", () => {});
  const { pg } = db;
  const { transaction } = pg;
  assert.ok(transaction);
  const failing: Partial<Deps> = { transaction: (work) => transaction((query) => work(refusing(query))) };
  const res = await db.call(user, "POST", `/conversations/${id}/archive`, { expectedRevision: 1 }, failing);
  assert.equal(res.status, 500);
  const state = async () => (await pg.query("SELECT archived, revision::int AS revision FROM conversations WHERE id = $1", [id])).rows[0];
  assert.deepEqual(await state(), { archived: false, revision: 1 });
  assert.equal((await db.call(user, "POST", `/conversations/${id}/archive`, { expectedRevision: 1 })).status, 200);
  assert.deepEqual(await state(), { archived: true, revision: 2 });
});
