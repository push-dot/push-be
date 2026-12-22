// Deleting a Code session on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const session = async (user: Person, status: string, minutesAgo = 0): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO code.code_sessions (id, owner_user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'Code', $3, now(), now() - make_interval(mins => $4))",
    [id, user.id, status, minutesAgo]);
  return id;
};
const remove = async (user: Person, id: string): Promise<number> => (await db!.call(user, "DELETE", `/code/sessions/${id}`)).status;

test("a user on any plan deletes an own session with its files, and the stored bytes are queued for deletion", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const id = await session(user, "completed");
  const key = `code/${crypto.randomUUID()}`;
  await db.pg.query(
    "INSERT INTO code.code_attachments (id, owner_user_id, session_id, name, media_type, kind, size_bytes, object_key, created_at) VALUES ($1, $2, $3, 'a.txt', 'text/plain', 'text', 3, $4, now())",
    [crypto.randomUUID(), user.id, id, key]);

  assert.equal(await remove(await db.person("FREE"), id), 404);
  assert.equal(await remove(user, id), 204);

  const left = await db.pg.query(
    "SELECT (SELECT count(*) FROM code.code_sessions WHERE id = $1)::int AS sessions, (SELECT count(*) FROM code.code_attachments WHERE owner_user_id = $2)::int AS files, (SELECT count(*) FROM code.code_attachment_purges WHERE object_key = $3)::int AS queued",
    [id, user.id, key]);
  assert.deepEqual(left.rows[0], { sessions: 0, files: 0, queued: 1 });
  assert.equal(await remove(user, id), 404);
});

test("a session with an active run stays, one whose run died can be deleted", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  assert.equal(await remove(user, await session(user, "running")), 409);
  assert.equal(await remove(user, await session(user, "running", 61)), 204);
});
