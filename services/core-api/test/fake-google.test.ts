import assert from "node:assert/strict";
import { test } from "node:test";

import { fakeGoogle } from "../test-support/fake-google.ts";
import { readJson } from "../test-support/recorder.ts";

test("fake Google answers Korean Gmail list, metadata, full body and calendar reads", async () => {
  const google = fakeGoogle();
  const list = await google.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=2");
  assert.equal(list.status, 200);
  const page = await readJson<{ messages: Array<{ id: string }>; historyId: string }>(list);
  assert.deepEqual(page.messages.map((message) => message.id), ["gm-001", "gm-002"]);
  assert.equal(page.historyId, "1005");

  const found = await google.fetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages?q=" + encodeURIComponent("면접"),
  );
  const search = await readJson<{ messages: Array<{ id: string }> }>(found);
  assert.deepEqual(search.messages.map((message) => message.id), ["gm-001"]);

  const full = await google.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/gm-001?format=full");
  const message = await readJson<{ payload: { body: { data: string } } }>(full);
  const body = Buffer.from(message.payload.body.data, "base64url").toString("utf8");
  assert.match(body, /1차 면접/);

  const events = await google.fetch(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=100&singleEvents=true",
  );
  const calendar = await readJson<{ items: Array<{ summary: string }>; nextSyncToken: string }>(events);
  assert.deepEqual(calendar.items.map((event) => event.summary), ["ACME 1차 면접", "점심 약속"]);
  assert.equal(calendar.nextSyncToken, "sync-token-1");

  const token = await google.fetch("https://oauth2.googleapis.com/token", { method: "POST" });
  assert.equal((await readJson<{ access_token: string }>(token)).access_token, "fake-access-token");
  assert.ok(google.requests.length >= 5);
});

test("fake Google rejects unknown routes and expired calendar sync tokens", async () => {
  const google = fakeGoogle();
  const missing = await google.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/nope");
  assert.equal(missing.status, 404);
  const expired = await google.fetch(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?syncToken=stale",
  );
  assert.equal(expired.status, 410);
});