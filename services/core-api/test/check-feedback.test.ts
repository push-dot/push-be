// E-17: hide/not-useful feedback is a row that suppresses the item for 30 days.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { CHECK_FEEDBACK_ACTIVE, isSuppressed } from "../src/routes/check-feedback.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("hidden feedback suppresses the item in SQL until it expires", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const created = await db.call(user, "POST", "/me/check-feedback", {
    itemKey: "suggestion:remote-work",
    action: "hide",
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.itemKey, "suggestion:remote-work");
  assert.equal(typeof created.data.expiresAt, "string");

  assert.equal(await isSuppressed(db.pg.query, user.id, "suggestion:remote-work"), true);
  assert.equal(await isSuppressed(db.pg.query, user.id, "suggestion:other"), false);
  const allowed = async (): Promise<boolean> => {
    const row = await db!.pg.query(
      `SELECT ${CHECK_FEEDBACK_ACTIVE} AS allowed`,
      [user.id, "suggestion:remote-work", new Date().toISOString()]);
    return Boolean(row.rows[0]?.allowed);
  };
  assert.equal(await allowed(), false);

  await db.pg.query(
    "UPDATE check_feedback SET expires_at = now() - interval '1 day' WHERE user_id = $1 AND item_key = $2",
    [user.id, "suggestion:remote-work"]);
  assert.equal(await isSuppressed(db.pg.query, user.id, "suggestion:remote-work"), false);
  assert.equal(await allowed(), true);
});

test("feedback rejects unknown actions and repeated hides keep one row", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  assert.equal((await db.call(user, "POST", "/me/check-feedback", {
    itemKey: "suggestion:remote-work", action: "delete",
  })).status, 400);
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await db.call(user, "POST", "/me/check-feedback", {
      itemKey: "suggestion:remote-work", action: "not_useful",
    })).status, 200);
  }
  const rows = await db.pg.query(
    "SELECT action FROM check_feedback WHERE user_id = $1 AND item_key = $2",
    [user.id, "suggestion:remote-work"]);
  assert.deepEqual(rows.rows.map((row) => row.action), ["not_useful"]);
});