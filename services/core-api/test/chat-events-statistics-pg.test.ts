// 0214 gathers no statistics about the chat event payload. No query is planned by its content.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("the chat event payload gathers no statistics", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const row = (await db.pg.query(
    `SELECT max(attstattarget) FILTER (WHERE attname = 'payload') AS payload,
            max(attstattarget) FILTER (WHERE attname = 'job_id') AS job_id
       FROM pg_attribute
      WHERE attrelid = 'public.chat_events'::regclass
        AND attname IN ('payload', 'job_id') AND NOT attisdropped`)).rows[0];
  assert.equal(row?.payload, 0);
  assert.ok(row?.job_id === null || row?.job_id === -1);
});
