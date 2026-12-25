// What DELETE /me does that no other test held, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import type { Query } from "../src/db.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const run = (sql: string, params: Array<unknown>) => db!.pg.query(sql, params);
const count = async (table: string, user: Person): Promise<number> =>
  Number((await run(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, [user.id])).rows[0].n);
const remove = async (user: Person) => assert.equal((await db!.call(user, "DELETE", "/me")).status, 204);

/** Ciphertext and nonce are only copied on deletion, so any bytes do. */
const grant = (user: Person, table: string) => run(
  `INSERT INTO ${table} (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce) VALUES ($1, 'access', 'a', 'refresh', 'r')`,
  [user.id]);

test("the grant that is queued for revocation is the refresh token, and the access token where there is none", SKIP, async () => {
  const user = await db!.person("FREE");
  await run("INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, scopes) VALUES ($1, 'access', 'a', 'refresh', 'r', '[]')", [user.id]);
  await grant(user, "github_user_tokens");
  await run("INSERT INTO google_drive_connections (user_id, access_ciphertext, access_nonce) VALUES ($1, 'only', 'o')", [user.id]);
  await remove(user);
  const rows = await run(
    "SELECT provider, convert_from(token_ciphertext, 'UTF8') AS token, convert_from(token_nonce, 'UTF8') AS nonce FROM oauth_revocations WHERE user_id = $1 ORDER BY provider, token_ciphertext", [user.id]);
  assert.deepEqual(rows.rows, [
    { provider: "github", token: "refresh", nonce: "r" },
    { provider: "google", token: "only", nonce: "o" },
    { provider: "google", token: "refresh", nonce: "r" },
  ]);
});

test("what came from a connected service goes at once, not with the purge 30 days later", SKIP, async () => {
  const user = await db!.person("FREE");
  await run("INSERT INTO google_messages (id, user_id, external_id) VALUES ($1, $2, 'm')", [randomUUID(), user.id]);
  await run("INSERT INTO google_calendar_channels (channel_id, user_id, token_hash, resource_id, expires_at) VALUES ($1, $2, 'h', 'r', now())", [randomUUID(), user.id]);
  await run("INSERT INTO calendar_changes (id, user_id, channel_id, received_at) VALUES ($1, $2, 'c', now())", [randomUUID(), user.id]);
  await run("INSERT INTO google_drive_files (user_id, file_id, status, picked_at) VALUES ($1, 'f', 'READY', now())", [user.id]);
  await run("INSERT INTO notion_page_selections (user_id, page_id) VALUES ($1, 'p')", [user.id]);
  await run("INSERT INTO integration_codes (code, user_id, code_challenge, payload, expires_at) VALUES ($1, $2, 'c', '{}', now())", [randomUUID(), user.id]);
  await run("INSERT INTO oauth_states (state, user_id, provider, code_challenge, redirect_uri, expires_at) VALUES ($1, $2, 'google', 'c', 'u', now())", [randomUUID(), user.id]);
  await remove(user);
  const tables = ["google_messages", "google_calendar_channels", "calendar_changes", "google_drive_files", "notion_page_selections", "integration_codes", "oauth_states"];
  const left: Array<string> = [];
  for (const table of tables) {if (await count(table, user) > 0) {left.push(table);}}
  assert.deepEqual(left, []);
});

test("the link to a GitHub App installation ends with the account", SKIP, async () => {
  const user = await db!.person("FREE");
  await run("INSERT INTO github_installations (user_id, installation_id) VALUES ($1, 1)", [user.id]);
  await remove(user);
  const row = await run("SELECT deleted_at IS NOT NULL AS ended FROM github_installations WHERE user_id = $1", [user.id]);
  assert.deepEqual(row.rows, [{ ended: true }]);
});

test("a deletion that breaks midway leaves the account as it was", SKIP, async () => {
  const user = await db!.person("FREE");
  await run("INSERT INTO user_devices (user_id, token, platform) VALUES ($1, $2, 'ios')", [user.id, user.id]);
  const transaction = db!.pg.transaction!;
  const failing = <T>(work: (q: Query) => Promise<T>): Promise<T> => transaction((q) => work(async (sql, params) => {
    if (sql.startsWith("DELETE FROM vault_keys")) {throw new Error("lost");}
    return q(sql, params);
  }));
  assert.equal((await db!.call(user, "DELETE", "/me", undefined, { transaction: failing })).status, 500);
  assert.equal(await count("user_devices", user), 1);
  const row = await run("SELECT deletion_requested_at FROM users WHERE id = $1", [user.id]);
  assert.equal(row.rows[0].deletion_requested_at, null);
});

test("Google is told to stop the calendar channel while the token is still there", SKIP, async () => {
  const user = await db!.person("FREE");
  const env = { GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "[REDACTED-SECRET-a3e5f908]", TOKEN_ENCRYPTION_KEY: "deletion-master" };
  const sealed = await encryptAes(await masterKey(env.TOKEN_ENCRYPTION_KEY), "at", user.id, "google");
  await run("INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, scopes) VALUES ($1, decode($2,'base64'), decode($3,'base64'), '[]')",
    [user.id, bytesToBase64(sealed.ciphertext), bytesToBase64(sealed.nonce)]);
  const channel = randomUUID();
  await run("INSERT INTO google_calendar_channels (channel_id, user_id, token_hash, resource_id, expires_at) VALUES ($1, $2, 'h', 'r', now() + interval '1 day')", [channel, user.id]);
  const stopped: Array<string> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/channels/stop")) {stopped.push(String(init?.body));}
    return new Response(null, { status: 204 });
  };
  assert.equal((await db!.call(user, "DELETE", "/me", undefined, { fetch: fetchImpl }, { env })).status, 204);
  assert.deepEqual(stopped, [JSON.stringify({ id: channel, resourceId: "r" })]);
});

test("an Apple code goes to Apple only from Push Bot, whose key it needs", SKIP, async (t) => {
  t.mock.method(console, "warn", () => undefined);
  t.mock.method(console, "error", () => undefined);
  const env = {
    APPLE_CLIENT_ID: "web", APPLE_BOT_BUNDLE_ID: "bot", APPLE_TEAM_ID: "t", APPLE_KEY_ID: "k",
    APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const asked = async (app: string): Promise<number> => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => { calls += 1; return new Response("{}", { status: 500 }); };
    const user = await db!.person("FREE");
    const res = await db!.call(user, "DELETE", "/me", { appleAuthorizationCode: "code" }, { fetch: fetchImpl }, { env, headers: { "x-client-app": app } });
    assert.equal(res.status, 204);
    return calls;
  };
  assert.equal(await asked("push"), 0);
  assert.ok(await asked("push-bot") > 0);
});
