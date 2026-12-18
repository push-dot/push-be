// M-40/O-40: PATCH /me/memories/:id is conditional on updated_at and writes its event in the
// same transaction. A stale writer gets the current server value.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("a stale memory edit answers 409 with the current server row and writes one event", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const id = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO user_memories (id, user_id, text, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)",
    [id, user.id, "원격 근무를 원해요", "2026-11-20T01:00:00Z"]);

  const listed = await db.call(user, "GET", "/me/memories");
  const row = (listed.body.data as Array<{ id: string; updatedAt: string }>).find((item) => item.id === id);
  assert.ok(row);
  const first = await db.call(user, "PATCH", `/me/memories/${id}`, {
    text: "주 2일 재택이면 괜찮아요", expectedUpdatedAt: row.updatedAt,
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.text, "주 2일 재택이면 괜찮아요");

  const stale = await db.call(user, "PATCH", `/me/memories/${id}`, {
    text: "다시 원격 근무", expectedUpdatedAt: row.updatedAt,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.error?.code, "CONFLICT");
  const current = stale.error?.details.current as { id?: string; text?: string } | undefined;
  assert.equal(current?.id, id);
  assert.equal(current?.text, "주 2일 재택이면 괜찮아요");

  const events = await db.pg.query(
    "SELECT kind, text FROM user_memory_events WHERE memory_id = $1", [id]);
  assert.deepEqual(events.rows.map((r) => [r.kind, r.text]), [["updated", "주 2일 재택이면 괜찮아요"]]);
});