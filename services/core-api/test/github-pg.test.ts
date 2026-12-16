// GitHub App connect on a migrated Postgres (BILLING_PG_URL): the state row must satisfy the real
// oauth_states constraints, and the callback must take it back for the same user.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const APP = { GITHUB_APP_ID: "1", GITHUB_APP_SLUG: "push-code-test" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("install stores a state that the callback accepts for the same user", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const user = await db.person("PRO");
  const install = await db.call(user, "POST", "/integrations/github/install", {}, {}, { env: APP });
  assert.equal(install.status, 200, JSON.stringify(install.body));
  const state = String(install.data.state);
  assert.match(String(install.data.installUrl), new RegExp(`^https://github\\.com/apps/push-code-test/installations/new\\?state=${state}$`));
  const rows = (await db.pg.query("SELECT user_id, purpose, final_uri FROM oauth_states WHERE state = $1", [state])).rows;
  assert.deepEqual(rows, [{ user_id: user.id, purpose: "GITHUB_APP", final_uri: "" }]);

  const res = await db.call(user, "GET", `/integrations/github/app/callback?state=${state}&installation_id=987654&setup_action=install`, undefined, {}, { env: APP });
  assert.equal(res.status, 302);
  const stored = (await db.pg.query("SELECT user_id FROM github_installations WHERE installation_id = 987654 AND deleted_at IS NULL")).rows;
  assert.deepEqual(stored, [{ user_id: user.id }]);
  await db.pg.query("DELETE FROM github_installations WHERE installation_id = 987654");
});
