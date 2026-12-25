import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { sha256Hex } from "../src/http.ts";
import { receiveCalendarWebhook, registerCalendarWatch } from "../src/routes/calendar-webhook.ts";
import { USER, ctxFor, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";

test("watch registration stores only the channel token hash", async () => {
  const master = "calendar-watch-master";
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER,
        access_ciphertext: bytesToBase64(sealed.ciphertext),
        access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null,
        refresh_nonce: null,
        token_expires_at: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        scopes: [GMAIL, CALENDAR],
      }];
    }
    return null;
  });
  let token = "";
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.match(String(input), /calendars\/primary\/events\/watch$/);
    const sent = parseJson<{ id: string; token: string; address: string }>(String(init?.body));
    token = sent.token;
    assert.equal(sent.address, "https://core.example/api/v1/integrations/google/calendar/webhook");
    return Response.json({ resourceId: "resource-1", expiration: "1797686400000" });
  };
  const ctx = ctxFor(
    { query, fetch: fetchImpl },
    {
      APP_ENV: "production",
      GOOGLE_CLIENT_ID: "c",
      GOOGLE_CLIENT_SECRET: "s",
      TOKEN_ENCRYPTION_KEY: master,
      GOOGLE_CALENDAR_ENABLED: "true",
      GOOGLE_CALENDAR_WATCH_ENABLED: "true",
      GOOGLE_CALENDAR_WEBHOOK_URL: "https://core.example/api/v1/integrations/google/calendar/webhook",
    },
    NOW,
  );
  const res = await registerCalendarWatch(ctx);
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { channelId: string; resourceId: string } }>(await res.text());
  assert.equal(body.data.resourceId, "resource-1");
  const insert = calls.find((call) => call.sql.includes("INSERT INTO google_calendar_channels"));
  assert.ok(insert);
  assert.equal(insert.params[0], body.data.channelId);
  assert.equal(insert.params[3], await sha256Hex(token));
  assert.notEqual(insert.params[3], token);
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event")));
});

test("a verified webhook records the change and marks the calendar stale", async () => {
  const token = "channel-token";
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_calendar_channels")) {
      return [{ user_id: USER, token_hash: "placeholder" }];
    }
    return null;
  });
  // The hash is computed asynchronously; rewrite the row it returns.
  const hash = await sha256Hex(token);
  const withHash: typeof query = async (sql, params = []) => {
    if (sql.includes("FROM google_calendar_channels")) {
      calls.push({ sql, params });
      return { rows: [{ user_id: USER, token_hash: hash }], rowCount: 1 };
    }
    return query(sql, params);
  };
  const request = new Request("https://core.example/api/v1/integrations/google/calendar/webhook", {
    method: "POST",
    headers: {
      "x-goog-channel-id": "channel-1",
      "x-goog-channel-token": token,
      "x-goog-resource-state": "exists",
      "x-goog-message-number": "7",
    },
  });
  const ctx = ctxFor({ query: withHash }, { APP_ENV: "production" }, NOW);
  ctx.request = request;
  const res = await receiveCalendarWebhook(ctx);
  assert.equal(res.status, 200);
  const change = calls.find((call) => call.sql.includes("INSERT INTO calendar_changes"));
  assert.ok(change);
  assert.equal(change.params[1], USER);
  assert.equal(change.params[3], "exists");
  assert.equal(change.params[4], 7);
  const stale = calls.find((call) => call.sql.includes("UPDATE google_integrations SET last_synced_at = NULL"));
  assert.ok(stale);

  const bad = ctxFor({ query: withHash }, { APP_ENV: "production" }, NOW);
  bad.request = new Request("https://core.example/api/v1/integrations/google/calendar/webhook", {
    method: "POST",
    headers: { "x-goog-channel-id": "channel-1", "x-goog-channel-token": "wrong" },
  });
  await assert.rejects(() => receiveCalendarWebhook(bad), /unauthenticated/);
});

test("watch registration without an https origin and without the variable is 503", async () => {
  const ctx = ctxFor({ query: recorder(() => null).query }, { APP_ENV: "development", GOOGLE_CALENDAR_ENABLED: "true", GOOGLE_CALENDAR_WATCH_ENABLED: "true" }, NOW);
  ctx.url = new URL("http://localhost:8787");
  await assert.rejects(registerCalendarWatch(ctx), { status: 503, code: "NOT_CONFIGURED" });
});
