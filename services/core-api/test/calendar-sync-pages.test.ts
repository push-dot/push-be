import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import type { FakeGoogleEvent, FakeGoogleFixtures } from "../test-support/fake-google.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const CALENDAR = "https://www.googleapis.com/auth/calendar.events";
const MASTER = "calendar-pages-master-key";

const events: Array<FakeGoogleEvent> = Array.from({ length: 250 }, (_, i) => {
  const start = new Date(Date.parse("2026-10-22T00:00:00Z") + i * 60_000).toISOString();
  const end = new Date(Date.parse(start) + 3_600_000).toISOString();
  return { id: `event-${i}`, status: "confirmed", summary: `event ${i}`, start: { dateTime: start }, end: { dateTime: end } };
});

const fixtures = (): FakeGoogleFixtures => ({
  profile: { emailAddress: "minji@example.com", historyId: "1" },
  messages: [],
  calendar: { nextSyncToken: "sync-token-2", events },
});

const sync = async (storedToken: string | null, summary?: string) => {
  const base = fixtures();
  const google = fakeGoogle({ ...base, calendar: { ...base.calendar, summary } });
  const sealed = await encryptAes(await masterKey(MASTER), "access-token", USER, "google");
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER,
        access_ciphertext: bytesToBase64(sealed.ciphertext),
        access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null,
        refresh_nonce: null,
        token_expires_at: null,
        created_at: "2026-10-01T00:00:00Z",
        updated_at: "2026-10-01T00:00:00Z",
        scopes: [CALENDAR],
        calendar_sync_token: storedToken,
      }];
    }
    return null;
  });
  const res = await handle(new Request("https://core.example/api/v1/integrations/google/sync", {
    method: "POST",
    headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000c1" },
  }), {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER,
    GOOGLE_CALENDAR_ENABLED: "true",
  }, { query, now: () => NOW, fetch: google.fetch });
  const body = parseJson<{ data: { result: { value: { events: number } } } }>(await res.text());
  return { res, body, calls, google };
};

const calendarUrls = (google: ReturnType<typeof fakeGoogle>): Array<URL> =>
  google.requests.filter((r) => r.url.includes("/calendar/")).map((r) => new URL(r.url));

test("one sync follows every calendar page and saves the last page's sync token", async () => {
  const { res, body, calls, google } = await sync(null);
  assert.equal(res.status, 202);
  assert.equal(body.data.result.value.events, 250);
  const urls = calendarUrls(google);
  assert.equal(urls.length, 3);
  assert.deepEqual(urls.map((u) => u.searchParams.get("pageToken")), [null, "1", "2"]);
  const timeMins = new Set(urls.map((u) => u.searchParams.get("timeMin")));
  assert.equal(timeMins.size, 1, "every page uses the same timeMin");
  for (const url of urls) {
    assert.equal(url.searchParams.get("maxResults"), "2500");
    assert.equal(url.searchParams.get("singleEvents"), "true");
  }
  const write = calls.find((c) => c.sql.includes("INSERT INTO google_messages"));
  assert.ok(write);
  assert.equal(parseJson<Array<unknown>>(String(write.params[4])).length, 250);
  const saved = calls.find((c) => c.sql.includes("INSERT INTO google_integrations"));
  assert.ok(saved);
  assert.equal(saved.params[8], "sync-token-2");
});

test("the next sync sends the saved sync token and singleEvents on every page", async () => {
  const { res, calls, google } = await sync("sync-token-2");
  assert.equal(res.status, 202);
  const urls = calendarUrls(google);
  assert.equal(urls.length, 3);
  for (const url of urls) {
    assert.equal(url.searchParams.get("syncToken"), "sync-token-2");
    assert.equal(url.searchParams.get("singleEvents"), "true");
  }
  const saved = calls.find((c) => c.sql.includes("INSERT INTO google_integrations"));
  assert.ok(saved);
  assert.equal(saved.params[8], "sync-token-2");
});

test("a 410 on the incremental sync restarts from the first page without the sync token", async () => {
  const { res, calls, google } = await sync("stale");
  assert.equal(res.status, 202);
  const urls = calendarUrls(google);
  assert.equal(urls.length, 4);
  assert.equal(urls[0].searchParams.get("syncToken"), "stale");
  const retried = urls.slice(1);
  assert.deepEqual(retried.map((u) => u.searchParams.get("pageToken")), [null, "1", "2"]);
  const timeMins = new Set(retried.map((u) => u.searchParams.get("timeMin")));
  assert.equal(timeMins.size, 1);
  for (const url of retried) {
    assert.equal(url.searchParams.get("syncToken"), null);
    assert.equal(url.searchParams.get("singleEvents"), "true");
  }
  const write = calls.find((c) => c.sql.includes("INSERT INTO google_messages"));
  assert.ok(write);
  assert.equal(parseJson<Array<unknown>>(String(write.params[4])).length, 250);
  const saved = calls.find((c) => c.sql.includes("INSERT INTO google_integrations"));
  assert.ok(saved);
  assert.equal(saved.params[8], "sync-token-2");
});

test("a sync stores the calendar name with the connection, and never clears it", async () => {
  const named = await sync("sync-token-2", " minji@example.com ");
  const write = named.calls.find((call) => call.sql.includes("SET calendar_name"));
  assert.deepEqual(write?.params, [USER, "minji@example.com"]);
  assert.doesNotMatch(JSON.stringify(named.body), /minji@example\.com/);
  const unnamed = await sync("sync-token-2");
  assert.equal(unnamed.calls.some((call) => call.sql.includes("SET calendar_name")), false);
});
