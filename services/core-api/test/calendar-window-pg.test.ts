// Only a window of the Google calendar is kept. Real Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { purgeOldGoogleEvents } from "../src/routes/google-calendar.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import type { FakeGoogleEvent } from "../test-support/fake-google.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";
const MASTER = "calendar-window-master-key";
const ENV = { GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s", TOKEN_ENCRYPTION_KEY: MASTER, GOOGLE_CALENDAR_ENABLED: "true" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const at = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();
const event = (id: string, days: number, summary = id): FakeGoogleEvent =>
  ({ id, status: "confirmed", summary, start: { dateTime: at(days) }, end: { dateTime: at(days + 0.04) } });

const connected = async (): Promise<string> => {
  const user = await db!.person("FREE");
  const token = await encryptAes(await masterKey(MASTER), "access-token", user.id, "google");
  await db!.pg.query(
    `INSERT INTO google_integrations (user_id, access_ciphertext, access_nonce, scopes) VALUES ($1::uuid, decode($2, 'base64'), decode($3, 'base64'), $4::jsonb)`,
    [user.id, bytesToBase64(token.ciphertext), bytesToBase64(token.nonce), JSON.stringify([CALENDAR])]);
  await db!.pg.query(
    "INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES (gen_random_uuid(), $1::uuid, 'calendar', '1.0', 'ko', now())", [user.id]);
  return user.id;
};

const unread = (id: string): FakeGoogleEvent => ({ id, status: "confirmed", summary: "secret title", start: { dateTime: "soon" }, end: { dateTime: "later" } });

type Stored = { external_id: string; title: string; revision: number };
const stored = async (user: string): Promise<Array<Stored>> =>
  (await db!.pg.query("SELECT external_id, title, revision FROM calendar_events WHERE user_id = $1::uuid ORDER BY external_id", [user])).rows
    .map((row) => ({ external_id: String(row.external_id), title: String(row.title), revision: Number(row.revision) }));

const sync = async (user: string, events: Array<FakeGoogleEvent>): Promise<void> => {
  const google = fakeGoogle({ profile: { emailAddress: "window@test.example", historyId: "1" }, messages: [], calendar: { nextSyncToken: "t", events } });
  const res = await db!.call({ id: user, plan: "FREE" }, "POST", "/integrations/google/sync", undefined, { fetch: google.fetch }, { env: ENV });
  assert.equal(res.status, 202);
};

test("a sync keeps the window, drops what left the calendar, and changes a revision only with the event", { skip }, async () => {
  const user = await connected();
  await sync(user, [event("a", 1), event("b", 2), event("old", -40), event("far", 200)]);
  assert.deepEqual((await stored(user)).map((row) => row.external_id), ["a", "b"]);

  await db!.pg.query(
    "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, updated_at) VALUES (gen_random_uuid(), $1::uuid, 'CUSTOM', 'own', now(), now(), now() - interval '90 days')", [user]);
  await sync(user, [event("b", 2, "renamed")]);
  const rows = await stored(user);
  assert.deepEqual(rows.map((row) => [row.title, row.revision]), [["renamed", 2], ["own", 1]]);

  const again = (await db!.pg.query("SELECT starts_at, ends_at FROM calendar_events WHERE user_id = $1::uuid AND external_id = 'b'", [user])).rows[0];
  await sync(user, [{ id: "b", status: "confirmed", summary: "renamed", start: { dateTime: new Date(String(again.starts_at)).toISOString() }, end: { dateTime: new Date(String(again.ends_at)).toISOString() } }]);
  assert.equal((await stored(user))[0].revision, 2, "the same event again is no new revision");
});

test("the hourly pass drops events past the window and all of them 30 days after the last sync that worked", { skip }, async () => {
  const user = await connected();
  const put = async (id: string, ends: number, synced: number, source = "GOOGLE"): Promise<void> => {
    await db!.pg.query(
      "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at, source, external_id, updated_at) VALUES (gen_random_uuid(), $1::uuid, 'CUSTOM', $2, $3, $3, $4, $2, $5)",
      [user, id, at(ends), source, at(synced)]);
  };
  await put("kept", 5, -29);
  await put("past", -31, 0);
  await put("stale", 5, -31);
  await put("own", -90, -90, "LOCAL");
  await purgeOldGoogleEvents(db!.pg.query);
  assert.deepEqual((await stored(user)).map((row) => row.external_id), ["kept", "own"]);
});

test("a registration number in an event title is masked before it is stored", { skip }, async () => {
  const user = await connected();
  await sync(user, [event("id", 1, "서류 제출 900101-1234567")]);
  assert.equal((await stored(user))[0].title, "서류 제출 900101-1******");
});

test("an event without a readable time is not stored, a stored one stays, a cancelled one goes", { skip }, async (context) => {
  const user = await connected();
  await sync(user, [event("held", 1), event("dropped", 2)]);
  await db!.pg.query("UPDATE calendar_events SET updated_at = now() - interval '29 days' WHERE user_id = $1::uuid", [user]);
  const lines: Array<string> = [];
  context.mock.method(console, "error", (line: unknown) => { lines.push(String(line)); });
  await sync(user, [event("good", 3), unread("new"), unread("held"), { id: "dropped", status: "cancelled", summary: "", start: {}, end: {} }]);

  const rows = (await db!.pg.query(
    "SELECT external_id, title, starts_at > now() AS kept_time, updated_at > now() - interval '1 day' AS seen FROM calendar_events WHERE user_id = $1::uuid ORDER BY external_id", [user])).rows;
  assert.deepEqual(rows.map((row) => [row.external_id, row.title, row.kept_time, row.seen]), [["good", "good", true, true], ["held", "held", true, true]]);
  assert.deepEqual(lines.filter((line) => line.startsWith("calendar")), ["calendar events left out, no readable time: 2"]);
});
