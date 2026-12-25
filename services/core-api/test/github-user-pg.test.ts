// The GitHub user token on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { storeUserAuthorization, userAccessToken } from "../src/github-user.ts";
import type { CoreEnv } from "../src/handler.ts";
import { ctxFor } from "../test-support/recorder.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const NOW = new Date("2026-12-07T00:00:00Z");
const env: CoreEnv = { APP_ENV: "production", GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "client", TOKEN_ENCRYPTION_KEY: "token-encryption-key-for-tests" };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

test("a disconnect made while the token is being refreshed stays", async (t) => {
  if (!pg) {return t.skip("set BILLING_PG_URL to a migrated Postgres");}
  const db = pg;
  const userId = crypto.randomUUID();
  await db.query("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, 'fixture')", [userId]);
  // The first grant expires in a second, so the next use refreshes it; the disconnect lands while GitHub answers that.
  let refreshing = false;
  const stub: typeof fetch = async (input) => {
    if (!String(input).endsWith("/access_token")) {return Response.json({ login: "octo" });}
    if (refreshing) {await db.query("DELETE FROM github_user_tokens WHERE user_id = $1", [userId]);}
    return Response.json({ access_token: crypto.randomUUID(), expires_in: 1, refresh_token: crypto.randomUUID(), refresh_token_expires_in: 3600 });
  };
  const ctx = ctxFor({ query: db.query, now: () => NOW, fetch: stub }, env, NOW);

  assert.equal(await storeUserAuthorization(ctx, userId, "code"), null);
  refreshing = true;
  assert.ok(await userAccessToken(ctx, userId), "the call under way still gets its token");

  assert.equal((await db.query("SELECT 1 FROM github_user_tokens WHERE user_id = $1", [userId])).rows.length, 0);
});
