// A posting's company can be longer than bots.company_name takes: it can come from the business registry.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("a company name over 200 characters is cut and still names one Bot", { skip: URL_ ? false : SKIP }, async () => {
  const user = await db!.person("FREE");
  const company = `긴 회사 ${"가".repeat(250)}`;
  const postingId = await db!.posting(company);

  const made = await db!.call(user, "POST", "/bots", { postingId });
  const again = await db!.call(user, "POST", "/bots", { postingId });
  const listed = await db!.call(user, "GET", `/bots?postingId=${postingId}`);

  assert.equal(made.status, 201);
  assert.equal(made.data.companyName, Array.from(company).slice(0, 200).join(""));
  assert.equal(again.status, 200);
  assert.equal(again.data.id, made.data.id);
  assert.ok(Array.isArray(listed.body.data));
  assert.equal(listed.body.data.length, 1);
});
