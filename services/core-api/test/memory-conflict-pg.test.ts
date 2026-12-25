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
  const rows = Array.isArray(listed.body.data) ? listed.body.data : [];
  const row = rows.find((item) => typeof item === "object" && item !== null && "id" in item && item.id === id);
  assert.ok(row && typeof row === "object" && "updatedAt" in row && typeof row.updatedAt === "string");
  const expectedUpdatedAt = row.updatedAt;
  const first = await db.call(user, "PATCH", `/me/memories/${id}`, {
    text: "주 2일 재택이면 괜찮아요", expectedUpdatedAt,
  });
  assert.equal(first.status, 200);
  assert.equal(first.data.text, "주 2일 재택이면 괜찮아요");

  const stale = await db.call(user, "PATCH", `/me/memories/${id}`, {
    text: "다시 원격 근무", expectedUpdatedAt,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.error?.code, "CONFLICT");
  const details = stale.error?.details;
  const current = typeof details === "object" && details !== null && "current" in details
    ? details.current
    : undefined;
  assert.ok(typeof current === "object" && current !== null);
  assert.ok("id" in current && current.id === id);
  assert.ok("text" in current && current.text === "주 2일 재택이면 괜찮아요");

  const events = await db.pg.query(
    "SELECT kind, text FROM user_memory_events WHERE memory_id = $1", [id]);
  assert.deepEqual(events.rows.map((r) => [r.kind, r.text]), [["updated", "주 2일 재택이면 괜찮아요"]]);

  const again = await db.call(user, "PATCH", `/me/memories/${id}`, {
    text: "주 2일  재택이면 괜찮아요", expectedUpdatedAt: first.data.updatedAt,
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.updatedAt, first.data.updatedAt, "the same sentence again changes nothing");
  const staleSame = await db.call(user, "PATCH", `/me/memories/${id}`, { text: "주 2일 재택이면 괜찮아요", expectedUpdatedAt });
  assert.equal(staleSame.status, 409);
  const after_ = await db.pg.query("SELECT kind FROM user_memory_events WHERE memory_id = $1", [id]);
  assert.equal(after_.rows.length, 1);
});