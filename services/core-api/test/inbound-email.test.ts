import assert from "node:assert/strict";
import { test } from "node:test";

import { extractEmailText, handleInboundEmail, senderVerified } from "../src/email-handler.ts";
import type { InboundEmailMessage } from "../src/email-handler.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { aliasHash } from "../src/routes/inbound-email.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const BOT = "00000000-0000-4000-8000-0000000000b1";
const ALIAS = "u7f3k9@inbound.example.com";
const EMAIL_ENV: CoreEnv = {
  APP_ENV: "production",
  EMAIL_INBOUND_ENABLED: "true",
  EMAIL_INBOUND_SECRET: "email-secret",
};

type InboundBody = {
  alias: string;
  sender: string;
  subject: string;
  snippet: string;
  bodyText: string;
  messageId: string;
  receivedAt: string;
  senderVerified?: boolean;
};

const cloudflare = (dkim: string, dmarc: string) =>
  `mx.cloudflare.net; ${dkim}; spf=pass smtp.mailfrom=acme.example; ${dmarc}`;

const fakeMessage = (
  raw: string,
  headers: Record<string, string>,
  rejected: Array<string>,
): InboundEmailMessage => ({
  from: "recruiter@acme.example",
  to: ALIAS,
  headers: new Headers(headers),
  raw: new Blob([raw]).stream(),
  rawSize: new TextEncoder().encode(raw).byteLength,
  setReject: (reason: string) => { rejected.push(reason); },
});

test("alias creation returns the address once and stores only its hash", async () => {
  const { calls, query } = recorder(() => null);
  const env: CoreEnv = { APP_ENV: "production", EMAIL_INBOUND_ENABLED: "true", INBOUND_EMAIL_DOMAIN: "inbound.example.com" };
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
  assert.match(body.data.address, /^push\+[A-Za-z0-9_-]{43}@inbound\.example\.com$/);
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
  assert.equal(unknown.status, 404);
  assert.equal(parseJson<{ error: { code: string } }>(await unknown.text()).error.code, "NOT_FOUND");
});

test("senderVerified trusts only one mx.cloudflare.net block with dkim=pass and dmarc=pass", () => {
  assert.equal(senderVerified(cloudflare("dkim=pass", "dmarc=pass")), true);
  assert.equal(senderVerified(cloudflare("dkim=fail", "dmarc=pass")), false);
  assert.equal(senderVerified("mx.cloudflare.net; dkim=pass; spf=pass"), false);
  assert.equal(
    senderVerified("evil.example; dkim=pass; dmarc=pass, mx.cloudflare.net; dkim=fail; dmarc=pass"),
    false,
  );
  assert.equal(
    senderVerified("mx.cloudflare.net; dkim=pass; dmarc=pass, mx.cloudflare.net; dkim=pass; dmarc=pass"),
    false,
  );
  assert.equal(senderVerified(null), false);
});

test("the email worker rejects a message when the alias is unknown", async () => {
  const rejected: Array<string> = [];
  const raw = ["From: recruiter@acme.example", `To: ${ALIAS}`, "Subject: hi", "", "hello"].join("\r\n");
  const message = fakeMessage(raw, { subject: "hi" }, rejected);
  await handleInboundEmail(message, EMAIL_ENV, { query: recorder(() => null).query });
  assert.deepEqual(rejected, ["unknown recipient"]);

  const kept: Array<string> = [];
  const hash = await aliasHash(ALIAS);
  const { query } = recorder((sql, params) => {
    if (sql.includes("FROM user_email_aliases") && params[0] === hash) {return [{ user_id: USER }];}
    return null;
  });
  await handleInboundEmail(fakeMessage(raw, { subject: "hi" }, kept), EMAIL_ENV, { query });
  assert.deepEqual(kept, []);
});

test("a mail without Message-ID gets a stable sha256 id", async () => {
  const hash = await aliasHash(ALIAS);
  const { calls, query } = recorder((sql, params) => {
    if (sql.includes("FROM user_email_aliases") && params[0] === hash) {return [{ user_id: USER }];}
    return null;
  });
  const raw = [
    "From: recruiter@acme.example",
    `To: ${ALIAS}`,
    "Date: Fri, 19 Dec 2026 01:02:03 +0000",
    "Subject: hello",
    "",
    "body text",
  ].join("\r\n");
  const headers = { subject: "hello", date: "Fri, 19 Dec 2026 01:02:03 +0000" };
  await handleInboundEmail(fakeMessage(raw, headers, []), EMAIL_ENV, { query });
  await handleInboundEmail(fakeMessage(raw, headers, []), EMAIL_ENV, { query });
  const inserts = calls.filter((call) => call.sql.includes("INSERT INTO inbound_emails"));
  assert.equal(inserts.length, 2);
  const [first, second] = inserts.map((call) => call.params[7]);
  assert.equal(typeof first, "string");
  assert.match(String(first), /^sha256:[0-9a-f]{64}$/);
  assert.equal(first, second);
});

test("an unverified sender is stored as an empty string, a verified one as given", async () => {
  const hash = await aliasHash(ALIAS);
  const { calls, query } = recorder((sql, params) => {
    if (sql.includes("FROM user_email_aliases") && params[0] === hash) {return [{ user_id: USER }];}
    return null;
  });
  const post = (body: InboundBody) => handle(
    new Request("https://core.example/api/v1/internal/email/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-email-secret": "email-secret" },
      body: JSON.stringify(body),
    }),
    EMAIL_ENV,
    { query, now: () => NOW },
  );
  const base = {
    alias: ALIAS,
    sender: "recruiter@acme.example",
    subject: "면접 안내",
    snippet: "내일 면접입니다",
    bodyText: "내일 14시에 면접이 있습니다.",
    messageId: "<m2@acme.example>",
    receivedAt: "2026-12-19T01:02:03Z",
  };
  assert.equal((await post({ ...base, senderVerified: false })).status, 200);
  assert.equal((await post({ ...base, senderVerified: true })).status, 200);
  const inserts = calls.filter((call) => call.sql.includes("INSERT INTO inbound_emails"));
  assert.equal(inserts[0].params[3], "");
  assert.equal(inserts[0].params[10], false);
  assert.equal(inserts[1].params[3], "recruiter@acme.example");
  assert.equal(inserts[1].params[10], true);
});

test("messageId is stored without one surrounding angle-bracket pair", async () => {
  const hash = await aliasHash(ALIAS);
  const { calls, query } = recorder((sql, params) => {
    if (sql.includes("FROM user_email_aliases") && params[0] === hash) {return [{ user_id: USER }];}
    return null;
  });
  const res = await handle(
    new Request("https://core.example/api/v1/internal/email/inbound", {
      method: "POST",
      headers: { "content-type": "application/json", "x-push-email-secret": "email-secret" },
      body: JSON.stringify({
        alias: ALIAS,
        sender: "recruiter@acme.example",
        subject: "hi",
        messageId: "<abc@x>",
        senderVerified: true,
      }),
    }),
    EMAIL_ENV,
    { query, now: () => NOW },
  );
  assert.equal(res.status, 200);
  const insert = calls.find((call) => call.sql.includes("INSERT INTO inbound_emails"));
  assert.ok(insert);
  assert.equal(insert.params[7], "abc@x");
});

test("bot service registry lists the four F-10 targets and stores a toggle", async () => {
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM bots")) {return [{ id: BOT }];}
    if (sql.includes("FROM google_integrations")) {
      return [{
        scopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/calendar.events.owned",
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