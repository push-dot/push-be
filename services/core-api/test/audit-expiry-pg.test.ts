// Records of actions on outside sites: deleted after 1 year, and not before.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { purgeOldBrowserActions } from "../src/audit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("only records older than a year are deleted, and a younger one cannot be", async (t) => {
  if (!db) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const { query } = db.pg;
  const add = async (age: string) => String((await query(
    "INSERT INTO browser_actions (action, origin, outcome, created_at) VALUES ('site_open', 'https://jobs.example', 'ok', now() - $1::text::interval) RETURNING id", [age])).rows[0].id);
  const old = await add("366 days 1 hour");
  const young = await add("364 days");
  assert.ok(await purgeOldBrowserActions(query) >= 1);
  const left = await query("SELECT id FROM browser_actions WHERE id = ANY($1::uuid[])", [[old, young]]);
  assert.deepEqual(left.rows.map((row) => row.id), [young]);
  await assert.rejects(query("DELETE FROM browser_actions WHERE id = $1", [young]), /append-only/);
});
