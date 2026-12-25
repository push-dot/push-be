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

test("a user authorization is stored sealed, reported by status, and removed on disconnect", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const user = await db.person("PRO");
  const env = { ...APP, GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "client-secret", TOKEN_ENCRYPTION_KEY: "enc-key" };
  const access = "ghu_PgAccessABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  const revoked: Array<string> = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: access, expires_in: 28_800, refresh_token: "ghr_PgRefreshABCDEFGHIJKLMNOPQRSTUVWXYZ01234", refresh_token_expires_in: 15_811_200 });
    }
    if (url === "https://api.github.com/user") {return Response.json({ login: "ada-gh" });}
    if (url.startsWith("https://api.github.com/applications/")) {
      revoked.push(typeof init?.body === "string" ? init.body : "");
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  };
  const authorized = async (code: string, extra = "") => {
    const install = await db?.call(user, "POST", "/integrations/github/install", {}, {}, { env });
    const state = String(install?.data.state);
    const res = await db?.call(user, "GET", `/integrations/github/app/callback?state=${state}&code=${code}${extra}`, undefined, { fetch }, { env });
    return { res, state };
  };
  const first = await authorized("one", "&installation_id=987655&setup_action=install");
  assert.equal(first.res?.status, 302);
  const again = await authorized("two");
  assert.equal(again.res?.status, 302);
  const rows = (await db.pg.query("SELECT github_login, position($2::bytea IN access_ciphertext) AS plain FROM github_user_tokens WHERE user_id = $1", [user.id, Buffer.from(access)])).rows;
  assert.deepEqual(rows, [{ github_login: "ada-gh", plain: 0 }]);
  const status = await db.call(user, "GET", "/integrations/github", undefined, {}, { env });
  assert.deepEqual([status.data.connected, status.data.userAuthorized, status.data.userLogin], [true, true, "ada-gh"]);

  assert.equal((await db.call(user, "DELETE", "/integrations/github", undefined, { fetch }, { env })).status, 204);
  assert.deepEqual(revoked, [JSON.stringify({ access_token: access })]);
  assert.equal((await db.pg.query("SELECT 1 FROM github_user_tokens WHERE user_id = $1", [user.id])).rows.length, 0);
  await db.pg.query("DELETE FROM github_installations WHERE installation_id = 987655");
});

test("disconnect with an unreadable user token still removes it and calls no provider", { skip: URL_ ? false : SKIP }, async () => {
  if (!db) {throw new Error(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query(
    `INSERT INTO github_user_tokens (user_id, github_login, access_ciphertext, access_nonce, access_expires_at, updated_at)
     VALUES ($1::uuid, 'ada-gh', decode('AA==', 'base64'), decode('AA==', 'base64'), now() + interval '1 hour', now())`, [user.id]);
  let asked = 0;
  const env = { ...APP, GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "app-secret", TOKEN_ENCRYPTION_KEY: "enc-key" };
  const res = await db.call(user, "DELETE", "/integrations/github", undefined,
    { fetch: async () => { asked += 1; return new Response(null, { status: 204 }); } }, { env });
  assert.equal(res.status, 204);
  assert.equal(asked, 0);
  assert.equal((await db.pg.query("SELECT 1 FROM github_user_tokens WHERE user_id = $1::uuid", [user.id])).rows.length, 0);
});
