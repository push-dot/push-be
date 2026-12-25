import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { sha256Hex } from "../src/http.ts";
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
  GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_CALENDAR_WATCH_ENABLED: "true", GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: MASTER,
  INTERNAL_JOB_TOKEN: "job-token", OAUTH_CALLBACK_ORIGIN: "https://api.push.test",
};

// What Google was asked: a watch with its address and channel, or a stop with the channel.
const google = (failFor = new Set<string>(), status = 500, answer = "no") => {
  const asked: Array<string> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const token = new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
    if (url.endsWith("/events/watch")) {
      const sent: { id: string; address: string } = JSON.parse(String(init?.body));
      if (failFor.has(token)) {return new Response(answer, { status });}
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
  const kept = [await channel(broken.id, DAY / 4), await channel(reauth.id, DAY / 2), await channel(leaving.id, DAY / 2)];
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

const notice = async (user: Awaited<ReturnType<typeof connected>>, env: Partial<CoreEnv> = SETTINGS) =>
  (await db!.call(user, "GET", "/integrations/google", undefined, { fetch: google().fetch }, { env })).data.changeNotice;
const changesOf = async (userId: string): Promise<number> =>
  Number((await db!.pg.query("SELECT count(*) AS n FROM calendar_changes WHERE user_id = $1", [userId])).rows[0]?.n);
const OFF = { ...SETTINGS, GOOGLE_CALENDAR_WATCH_ENABLED: "false" };

/** A channel with a token Google would send, ending in `endsIn`. */
const hooked = async (userId: string, endsIn: number) => {
  const id = await channel(userId, endsIn);
  await db!.pg.query("UPDATE google_calendar_channels SET token_hash = $2 WHERE channel_id = $1", [id, await sha256Hex("tok")]);
  return id;
};
const post = (channelId: string, env: Partial<CoreEnv> = SETTINGS) => handle(
  new Request("https://core.internal" + HOOK, { method: "POST", headers: {
    "x-goog-channel-id": channelId, "x-goog-channel-token": "tok", "x-goog-resource-state": "exists", "x-goog-message-number": "2" } }),
  { APP_ENV: "production", ...env }, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), fetch: google().fetch });

void test("switched off: no new channel and no renewal, while a channel that exists is still served", { skip: !url }, async () => {
  await db!.pg.query("DELETE FROM google_calendar_channels", []);
  const user = await connected();
  const g = google();
  const refused = await db!.call(user, "POST", WATCH, undefined, { fetch: g.fetch }, { env: OFF });
  assert.equal(refused.status, 403);
  assert.match(JSON.stringify(refused), /FEATURE_DISABLED/);
  const id = await hooked(user.id, DAY / 2);
  await renew(g.fetch, OFF);
  assert.deepEqual(g.asked, []);
  assert.equal(await notice(user, OFF), "OFF");
  assert.equal((await post(id, OFF)).status, 200);
  assert.equal(await changesOf(user.id), 1);
  await db!.call(user, "DELETE", "/integrations/google", undefined, { fetch: g.fetch }, { env: OFF });
  assert.equal(g.asked[0], `stop at-${user.id} ${id} res`);
});

void test("the state is OFF before the first ask, ON while a channel runs, ENDED after it ran out", { skip: !url }, async () => {
  const user = await connected();
  assert.equal(await notice(user), "OFF");
  const id = await channel(user.id, DAY);
  assert.equal(await notice(user), "ON");
  await db!.pg.query("UPDATE google_calendar_channels SET expires_at = now() - interval '1 second' WHERE channel_id = $1", [id]);
  assert.equal(await notice(user), "ENDED");
  // Ended: the hourly run leaves it, also after a new sign-in; the person asks again.
  const g = google();
  await renew(g.fetch);
  assert.ok(!g.asked.some((line) => line.includes(user.id)), g.asked.join("\n"));
  assert.equal(await notice(user), "ENDED");
  await db!.call(user, "POST", WATCH, undefined, { fetch: g.fetch }, { env: SETTINGS });
  assert.equal(await notice(user), "ON");
});

for (const status of [401, 403, 404, 410]) {
  void test(`a renewal Google refuses with ${status} ends the channel and is not asked again`, { skip: !url }, async () => {
    await db!.pg.query("DELETE FROM google_calendar_channels", []);
    const user = await connected();
    const id = await hooked(user.id, DAY / 2);
    const g = google(new Set(["at-" + user.id]), status);
    assert.partialDeepStrictEqual(await (await renew(g.fetch)).json(), { data: { failed: 1 } });
    assert.equal(await notice(user), "ENDED");
    assert.deepEqual(await channelsOf(user.id), [id]);
    assert.partialDeepStrictEqual(await (await renew(g.fetch)).json(), { data: { renewed: 0, failed: 0 } });
    // What still comes in on it is received and nothing more.
    assert.equal((await post(id)).status, 200);
    assert.equal(await changesOf(user.id), 0);
  });
}

void test("another failure is tried again, and a refusal of a new ask leaves the running channel", { skip: !url }, async () => {
  await db!.pg.query("DELETE FROM google_calendar_channels", []);
  const user = await connected();
  await channel(user.id, DAY / 2);
  const g = google(new Set(["at-" + user.id]));
  for (let run = 0; run < 2; run += 1) {
    assert.partialDeepStrictEqual(await (await renew(g.fetch)).json(), { data: { failed: 1 } });
  }
  assert.equal(await notice(user), "ON");
  const no = google(new Set(["at-" + user.id]), 403);
  assert.equal((await db!.call(user, "POST", WATCH, undefined, { fetch: no.fetch }, { env: SETTINGS })).status, 502);
  assert.equal(await notice(user), "ON");
});

void test("no line of the log and nothing of the state holds anything of an event", { skip: !url }, async (t) => {
  await db!.pg.query("DELETE FROM google_calendar_channels", []);
  const user = await connected();
  const eventId = crypto.randomUUID();
  const starts = "2031-05-05T01:00:00.000Z";
  await db!.pg.query(
    `INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source, updated_at)
     VALUES ($1,$2,'CUSTOM','quarterly secret review',$3,$3,'GOOGLE',now())`, [eventId, user.id, starts]);
  const lines: Array<string> = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    t.mock.method(console, level, (...args: Array<unknown>) => { lines.push(args.map(String).join(" ")); });
  }
  const id = await hooked(user.id, DAY / 2);
  await post(id);
  await renew(google(new Set(["at-" + user.id]), 410).fetch);
  const answer = await db!.call(user, "GET", "/integrations/google", undefined, { fetch: google().fetch }, { env: SETTINGS });
  const said = lines.join("\n") + JSON.stringify(answer);
  for (const part of ["quarterly secret review", eventId, "2031-05-05"]) {assert.ok(!said.includes(part), part);}
});

const LIMIT_ANSWERS: Array<[string, object]> = [
  ["rateLimitExceeded", { errors: [{ reason: "rateLimitExceeded" }] }],
  ["userRateLimitExceeded", { errors: [{ reason: "userRateLimitExceeded" }] }],
  ["quotaExceeded", { errors: [{ reason: "quotaExceeded" }] }],
  ["dailyLimitExceeded", { errors: [{ reason: "dailyLimitExceeded" }] }],
  ["a reason in details", { details: [{ reason: "rateLimitExceeded" }] }],
  ["RESOURCE_EXHAUSTED", { status: "RESOURCE_EXHAUSTED" }],
];
for (const [name, error] of LIMIT_ANSWERS) {
  void test(`a 403 for a limit (${name}) keeps the channel and is tried again, with nothing of it in the log`, { skip: !url }, async (t) => {
    await db!.pg.query("DELETE FROM google_calendar_channels", []);
    const user = await connected();
    await channel(user.id, DAY / 2);
    const lines: Array<string> = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      t.mock.method(console, level, (...args: Array<unknown>) => { lines.push(args.map(String).join(" ")); });
    }
    const g = google(new Set(["at-" + user.id]), 403, JSON.stringify({ error: { ...error, message: "body-only-words" } }));
    for (let run = 0; run < 2; run += 1) {
      assert.partialDeepStrictEqual(await (await renew(g.fetch)).json(), { data: { failed: 1 } });
    }
    assert.equal(await notice(user), "ON");
    assert.ok(!lines.join("\n").includes("body-only-words"), lines.join("\n"));
  });
}

for (const answer of ['{"error":{"errors":[{"reason":"forbidden"}]}}', "", "not json", "null"]) {
  void test(`a 403 without a limit reason ends the channel: ${answer || "no body"}`, { skip: !url }, async () => {
    await db!.pg.query("DELETE FROM google_calendar_channels", []);
    const user = await connected();
    await channel(user.id, DAY / 2);
    await renew(google(new Set(["at-" + user.id]), 403, answer).fetch);
    assert.equal(await notice(user), "ENDED");
  });
}
