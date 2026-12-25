// Disconnecting Google removes every synced row and its push channel, then revokes the refresh token.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const MASTER = "google-disconnect-pg-master";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

test("disconnect deletes synced Google data and revokes the refresh token", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const key = await masterKey(MASTER);
  const access = await encryptAes(key, "access-token", user.id, "google");
  const refresh = await encryptAes(key, "refresh-token", user.id, "google");
  await db.pg.query(
    `INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, refresh_ciphertext, refresh_nonce, scopes, calendar_sync_token, created_at, updated_at)
     VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), decode($4, 'base64'), decode($5, 'base64'), $6::jsonb, 'sync-1', now(), now())`,
    [user.id, bytesToBase64(access.ciphertext), bytesToBase64(access.nonce), bytesToBase64(refresh.ciphertext), bytesToBase64(refresh.nonce), JSON.stringify([CALENDAR])]);
  await db.pg.query(
    "INSERT INTO google_messages (id, user_id, external_id) VALUES ($1::uuid, $2::uuid, 'gm-1')",
    [crypto.randomUUID(), user.id]);
  await db.pg.query(
    `INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source, external_id)
     VALUES ($1::uuid, $2::uuid, 'CUSTOM', '면접', now(), now() + interval '1 hour', 'GOOGLE', 'gev-1')`,
    [crypto.randomUUID(), user.id]);
  await db.pg.query(
    "INSERT INTO google_calendar_channels (channel_id, user_id, token_hash) VALUES ('channel-1', $1::uuid, 'hash')",
    [user.id]);
  await db.pg.query(
    "INSERT INTO calendar_changes (id, user_id, channel_id, received_at) VALUES ($1::uuid, $2::uuid, 'channel-1', now())",
    [crypto.randomUUID(), user.id]);

  const google = fakeGoogle();
  const res = await db.call(user, "DELETE", "/integrations/google", undefined, { fetch: google.fetch }, { env: { TOKEN_ENCRYPTION_KEY: MASTER } });
  assert.equal(res.status, 204);
  const revoke = google.requests.find((r) => r.url.includes("/revoke"));
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "refresh-token");

  const count = async (sql: string): Promise<number> => Number((await db!.pg.query(sql, [user.id])).rows[0]?.n);
  assert.equal(await count("SELECT count(*)::int AS n FROM google_integrations WHERE user_id = $1::uuid"), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM google_messages WHERE user_id = $1::uuid"), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM calendar_events WHERE user_id = $1::uuid AND source = 'GOOGLE'"), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM google_calendar_channels WHERE user_id = $1::uuid"), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM calendar_changes WHERE user_id = $1::uuid"), 0);
  assert.equal(await count("SELECT count(*)::int AS n FROM oauth_revocations WHERE user_id = $1::uuid"), 0);

  await db.pg.query("DELETE FROM users WHERE id = $1::uuid", [user.id]);
});
