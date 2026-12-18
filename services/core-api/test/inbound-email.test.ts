import assert from "node:assert/strict";
import { test } from "node:test";

import { extractEmailText } from "../src/email-handler.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { aliasHash } from "../src/routes/inbound-email.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const BOT = "00000000-0000-4000-8000-0000000000b1";
const ALIAS = "u7f3k9@inbound.example.com";

test("alias creation returns the address once and stores only its hash", async () => {
  const { calls, query } = recorder(() => null);
  const env: CoreEnv = { APP_ENV: "production", INBOUND_EMAIL_DOMAIN: "inbound.example.com" };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/email/alias", {
      method: "POST",
      headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000e1" },
    }),
    env,
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { address: string; domain: string } }>(await res.text());
  assert.match(body.data.address, /^u[A-Za-z0-9_-]+@inbound\.example\.com$/);
  assert.equal(body.data.domain, "inbound.example.com");
  const insert = calls.find((call) => call.sql.includes("INSERT INTO user_email_aliases"));
  assert.ok(insert);
  assert.equal(insert.params[1], await aliasHash(body.data.address));
  assert.notEqual(insert.params[1], body.data.address);
});

test("inbound email is stored for the alias owner and audited, not for an unknown alias", async () => {
  const hash = await aliasHash(ALIAS);
  const { calls, query } = recorder((sql, params) => {
    if (sql.includes("FROM user_email_aliases") && params[0] === hash) {return [{ user_id: USER }];}
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    EMAIL_INBOUND_ENABLED: "true",
    EMAIL_INBOUND_SECRET: "email-secret",
  };
  const body = {
    alias: ALIAS,
    sender: "recruiter@acme.example",
    subject: "면접 안내",
    snippet: "내일 면접입니다",
    bodyText: "내일 14시에 면접이 있습니다.",
    messageId: "<m1@acme.example>",
    receivedAt: "2026-12-19T01:02:03Z",
  };
  const res = await handle(
    new Request("https://core.example/api/v1/internal/email/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-email-secret": "email-secret" },
      body: JSON.stringify(body),
    }),
    env,
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(parseJson<{ data: { stored: boolean } }>(await res.text()), { data: { stored: true } });
  const insert = calls.find((call) => call.sql.includes("INSERT INTO inbound_emails"));
  assert.ok(insert);
  assert.equal(insert.params[1], USER);
  assert.equal(insert.params[2], hash);
  assert.equal(insert.params[4], "면접 안내");
  assert.equal(insert.params[6], "내일 14시에 면접이 있습니다.");
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event")));

  const wrongSecret = await handle(
    new Request("https://core.example/api/v1/internal/email/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-email-secret": "nope" },
      body: JSON.stringify(body),
    }),
    env,
    { query, now: () => NOW },
  );
  assert.equal(wrongSecret.status, 401);

  const unknown = await handle(
    new Request("https://core.example/api/v1/internal/email/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-email-secret": "email-secret" },
      body: JSON.stringify({ ...body, alias: "unknown@inbound.example.com" }),
    }),
    env,
    { query, now: () => NOW },
  );
  assert.deepEqual(parseJson<{ data: { stored: boolean } }>(await unknown.text()), { data: { stored: false } });
});

test("bot service registry lists the four F-10 targets and stores a toggle", async () => {
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM bots")) {return [{ id: BOT }];}
    if (sql.includes("FROM google_integrations")) {
      return [{
        scopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/calendar.events",
        ],
      }];
    }
    if (sql.includes("FROM user_email_aliases")) {return [{ user_id: USER }];}
    if (sql.includes("FROM bot_service_connections")) {return [{ service: "EMAIL", enabled: false }];}
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    GOOGLE_GMAIL_BETA_ENABLED: "true",
    EMAIL_INBOUND_ENABLED: "true",
  };
  const res = await handle(
    new Request(`https://core.example/api/v1/bots/${BOT}/services`, {
      headers: { authorization: "Bearer t" },
    }),
    env,
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  const body = parseJson<{ data: { services: Array<{ service: string; featureEnabled: boolean; connected: boolean; enabled: boolean }> } }>(await res.text());
  assert.deepEqual(body.data.services.map((s) => s.service), [
    "GMAIL", "GOOGLE_CALENDAR", "GOOGLE_DRIVE", "EMAIL",
  ]);
  const byName = Object.fromEntries(body.data.services.map((s) => [s.service, s]));
  assert.equal(byName.GMAIL.connected, true);
  assert.equal(byName.EMAIL.connected, true);
  assert.equal(byName.EMAIL.enabled, false);
  assert.equal(byName.GOOGLE_DRIVE.featureEnabled, false);
  assert.equal(byName.GOOGLE_DRIVE.connected, false);

  const put = await handle(
    new Request(`https://core.example/api/v1/bots/${BOT}/services`, {
      method: "PUT",
      headers: {
        authorization: "Bearer t",
        "content-type": "application/json",
        "idempotency-key": "00000000-0000-4000-8000-0000000000e2",
      },
      body: JSON.stringify({ service: "GOOGLE_DRIVE", enabled: true }),
    }),
    env,
    { query, now: () => NOW },
  );
  assert.equal(put.status, 200);
  assert.deepEqual(parseJson<{ data: { service: string; enabled: boolean } }>(await put.text()), {
    data: { service: "GOOGLE_DRIVE", enabled: true },
  });
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO bot_service_connections")));
});

test("the email worker extracts text/plain from a multipart message", () => {
  const plain = Buffer.from("면접은 14시입니다", "utf8").toString("base64");
  const raw = [
    "From: recruiter@acme.example",
    "To: u7f3k9@inbound.example.com",
    "Subject: =?UTF-8?B?=?=",
    "Content-Type: multipart/alternative; boundary=b1",
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    plain,
    "--b1",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<html><body><p>면접은 15시입니다</p></body></html>",
    "--b1--",
    "",
  ].join("\r\n");
  assert.equal(extractEmailText(raw), "면접은 14시입니다");
});