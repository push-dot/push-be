// 0213 drops the outbox notify. Nothing listens, so an insert must not create the trigger or the function.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("an outbox insert has no notify trigger", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const row = (await db.pg.query(
    `SELECT to_regclass('public.outbox') IS NOT NULL AS outbox,
            EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'outbox_notify' AND NOT tgisinternal) AS trigger,
            EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'notify_outbox') AS fn`)).rows[0];
  assert.deepEqual(row, { outbox: true, trigger: false, fn: false });
});
