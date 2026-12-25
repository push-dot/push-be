import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { CoreEnv } from "../src/types.ts";

const url = process.env.BILLING_PG_URL;
let db: Awaited<ReturnType<typeof botsPg>> | null = null;
before(async () => { if (url) {db = await botsPg(url);} });
after(async () => { await db?.close(); });
const MASTER = "calendar-watch-master";
const HOOK = "/api/v1/integrations/google/calendar/webhook";
const WATCH = "/integrations/google/calendar/watch";
const DAY = 24 * 60 * 60 * 1000;
const SETTINGS: Partial<CoreEnv> = {
  GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: MASTER,
  INTERNAL_JOB_TOKEN: "job-token", OAUTH_CALLBACK_ORIGIN: "https://api.push.test",
};

// What Google was asked: a watch with its address and channel, or a stop with the channel.
const google = (failFor = new Set<string>()) => {
  const asked: Array<string> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const token = new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
    if (url.endsWith("/events/watch")) {
      const sent: { id: string; address: string } = JSON.parse(String(init?.body));
      if (failFor.has(token)) {return new Response("no", { status: 500 });}
      asked.push(`watch ${token} ${sent.address}`);
      return Response.json({ resourceId: "r-" + sent.id, expiration: String(Date.now() + 7 * DAY) });
    }
    if (url.endsWith("/channels/stop")) {
      const sent: { id: string; resourceId: string } = JSON.parse(String(init?.body));
      asked.push(`stop ${token} ${sent.id} ${sent.resourceId}`);
      return new Response(null, { status: 204 });
    }
    return new Response("{}");
  };
  return { asked, fetch: fetchImpl };
};

const connected = async (needsReauth = false) => {
  const user = await db!.person("FREE");
  const sealed = await encryptAes(await masterKey(MASTER), "at-" + user.id, user.id, "google");
  await db!.pg.query(
    `INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, scopes, needs_reauth, created_at, updated_at)
     VALUES ($1, decode($2,'base64'), decode($3,'base64'), '[]'::jsonb, $4, now(), now())`,
    [user.id, bytesToBase64(sealed.ciphertext), bytesToBase64(sealed.nonce), needsReauth]);
  await db!.pg.query("INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES (gen_random_uuid(), $1, 'calendar', '1', 'ko', now())", [user.id]);
  return user;
};

const channel = async (userId: string, endsIn: number) => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO google_calendar_channels (channel_id, user_id, resource_id, token_hash, expires_at, created_at) VALUES ($1,$2,'res',$3,$4,now() - interval '1 day')",
    [id, userId, "h", new Date(Date.now() + endsIn).toISOString()]);
  return id;
};
const channelsOf = async (userId: string): Promise<Array<string>> =>
  (await db!.pg.query("SELECT channel_id FROM google_calendar_channels WHERE user_id = $1", [userId])).rows.map((row) => String(row.channel_id));

const renew = (fetchImpl: typeof fetch, env: Partial<CoreEnv> = SETTINGS) => handle(
  new Request("https://core.internal/api/v1/internal/calendar-watch/renew", { method: "POST", headers: { authorization: "Bearer job-token" } }),
  { APP_ENV: "production", ...env }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), fetch: fetchImpl });

void test("the address is the callback origin, and the variable overrides it", { skip: !url }, async () => {
  const user = await connected();
  for (const [env, address] of [
    [{ ...SETTINGS }, "https://api.push.test" + HOOK],
    [{ ...SETTINGS, GOOGLE_CALENDAR_WEBHOOK_URL: "https://other.test/hook" }, "https://other.test/hook"],
  ] as const) {
    const g = google();
    const res = await db!.call(user, "POST", WATCH, undefined, { fetch: g.fetch }, { env });
    assert.equal(res.status, 200);
    assert.equal(g.asked.find((line) => line.startsWith("watch")), `watch at-${user.id} ${address}`);
  }
});

void test("asking twice leaves one channel and stops the first", { skip: !url }, async () => {
  const user = await connected();
  const g = google();
  const first = await db!.call(user, "POST", WATCH, undefined, { fetch: g.fetch }, { env: SETTINGS });
  const second = await db!.call(user, "POST", WATCH, undefined, { fetch: g.fetch }, { env: SETTINGS });
  assert.deepEqual(await channelsOf(user.id), [String(second.data.channelId)]);
  assert.ok(g.asked.includes(`stop at-${user.id} ${String(first.data.channelId)} r-${String(first.data.channelId)}`), g.asked.join("\n"));
});

void test("the hourly run replaces channels that end within a day, new one first, and one failure stops nobody", { skip: !url }, async () => {
  await db!.pg.query("DELETE FROM google_calendar_channels", []);
  const soon = await connected();
  const later = await connected();
  const broken = await connected();
  const reauth = await connected(true);
  const leaving = await connected();
  await db!.pg.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [leaving.id]);
  const old = await channel(soon.id, DAY / 2);
  const far = await channel(later.id, 3 * DAY);
  const kept = [await channel(broken.id, -DAY), await channel(reauth.id, DAY / 2), await channel(leaving.id, DAY / 2)];
  const g = google(new Set(["at-" + broken.id]));
  const res = await renew(g.fetch);
  assert.partialDeepStrictEqual(await res.json(), { data: { renewed: 1, failed: 1 } });
  assert.deepEqual(g.asked, [`watch at-${soon.id} https://api.push.test${HOOK}`, `stop at-${soon.id} ${old} res`]);
  assert.equal((await channelsOf(soon.id)).length, 1);
  assert.notEqual((await channelsOf(soon.id))[0], old);
  assert.deepEqual(await channelsOf(later.id), [far]);
  assert.deepEqual([...await channelsOf(broken.id), ...await channelsOf(reauth.id), ...await channelsOf(leaving.id)], kept);
  // The next run takes the failed one again, and no longer the renewed one.
  const again = google();
  await renew(again.fetch);
  assert.deepEqual(again.asked.filter((line) => line.startsWith("watch")), [`watch at-${broken.id} https://api.push.test${HOOK}`]);
});

void test("the terms rule keeps a channel from being renewed", { skip: !url }, async () => {
  await db!.pg.query("DELETE FROM google_calendar_channels", []);
  const user = await connected();
  await db!.pg.query("DELETE FROM user_consents WHERE user_id = $1", [user.id]);
  await channel(user.id, DAY / 2);
  const g = google();
  await renew(g.fetch, { ...SETTINGS, TERMS_1_4_PUBLISHED_ON: "2100-01-01" });
  assert.deepEqual(g.asked, []);
});

void test("disconnecting stops the channel at Google and deletes the row, also when the token does not work", { skip: !url }, async () => {
  const user = await connected();
  const id = await channel(user.id, DAY);
  const g = google();
  assert.equal((await db!.call(user, "DELETE", "/integrations/google", undefined, { fetch: g.fetch }, { env: SETTINGS })).status, 204);
  assert.equal(g.asked[0], `stop at-${user.id} ${id} res`);
  assert.deepEqual(await channelsOf(user.id), []);

  const bad = await connected();
  await channel(bad.id, DAY);
  const none = google();
  assert.equal((await db!.call(bad, "DELETE", "/integrations/google", undefined, { fetch: none.fetch }, { env: { ...SETTINGS, TOKEN_ENCRYPTION_KEY: "another" } })).status, 204);
  assert.deepEqual(none.asked, []);
  assert.deepEqual(await channelsOf(bad.id), []);
});
