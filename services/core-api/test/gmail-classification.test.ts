import assert from "node:assert/strict";
import { test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { classifyByRules, classifyNewMessages } from "../src/mail-classification.ts";
import { USER, ctxFor, parseJson, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-19T00:00:00Z");
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";

const gmailReadFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("/messages/m1?format=full")) {
    return Response.json({
      payload: {
        mimeType: "text/plain",
        body: { data: Buffer.from("면접은 14시입니다", "utf8").toString("base64url") },
      },
    });
  }
  return new Response("{}", { status: 404 });
};

const syncClassifyFetch: typeof fetch = async (input) => {
  const url = String(input);
  if (url.includes("/messages?")) {
    return Response.json({ messages: [{ id: "m1" }, { id: "m2" }], historyId: "10" });
  }
  if (url.includes("/messages/m1")) {
    return Response.json({
      id: "m1", threadId: "t1", snippet: "면접", internalDate: "1766000000000",
      payload: { headers: [{ name: "Subject", value: "면접 안내" }] },
    });
  }
  if (url.includes("/messages/m2")) {
    return Response.json({
      id: "m2", threadId: "t2", snippet: "문의", internalDate: "1766000000000",
      payload: { headers: [{ name: "Subject", value: "채용 문의" }] },
    });
  }
  if (url.includes("/calendar/")) {return Response.json({ nextSyncToken: "s2", items: [] });}
  if (url === "https://ai.test/internal/mail/classify") {
    return Response.json({ data: { categories: { m2: "RECRUITING" } } });
  }
  return new Response("{}", { status: 404 });
};

test("rules decide clear recruiting mail and leave only ambiguous mail to the model", () => {
  assert.deepEqual(
    classifyByRules({ id: "1", sender: "no-reply@saramin.co.kr", subject: "서류 전형 안내", snippet: "" }),
    { category: "RECRUITING", certain: true },
  );
  assert.deepEqual(
    classifyByRules({ id: "2", sender: "hr@acme.example", subject: "면접 일정 안내", snippet: "" }),
    { category: "INTERVIEW", certain: true },
  );
  assert.deepEqual(
    classifyByRules({ id: "3", sender: "hr@acme.example", subject: "최종 합격 안내", snippet: "" }),
    { category: "RESULT", certain: true },
  );
  assert.deepEqual(
    classifyByRules({ id: "4", sender: "news@example.com", subject: "주간 소식", snippet: "" }),
    { category: "OTHER", certain: true },
  );
  assert.deepEqual(
    classifyByRules({ id: "5", sender: "kim@acme.example", subject: "채용 관련 문의", snippet: "" }),
    { category: null, certain: false },
  );
});

test("classification writes rule and light-model categories once, then audits", async () => {
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_messages") && sql.includes("classified_at IS NULL")) {
      return [
        { external_id: "m1", sender: "hr@acme.example", subject: "면접 안내", snippet: "" },
        { external_id: "m2", sender: "news@example.com", subject: "주간 소식", snippet: "" },
        { external_id: "m3", sender: "kim@acme.example", subject: "채용 관련 문의", snippet: "" },
      ];
    }
    return null;
  });
  const seen: Array<string> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (url === "https://ai.test/internal/mail/classify") {
      const body = parseJson<{ userId: string; messages: Array<{ id: string }> }>(String(init?.body));
      assert.equal(body.userId, USER);
      assert.deepEqual(body.messages.map((m) => m.id), ["m3"]);
      return Response.json({ data: { categories: { m3: "RECRUITING" } } });
    }
    return new Response("{}", { status: 404 });
  };
  const ctx = ctxFor(
    { query, fetch: fetchImpl },
    { APP_ENV: "production", AI_ORIGIN: "https://ai.test", AI_SHARED_SECRET: "s" },
    NOW,
  );

  assert.equal(await classifyNewMessages(ctx, ["m1", "m2", "m3"]), 3);
  assert.deepEqual(seen, ["https://ai.test/internal/mail/classify"]);
  const update = calls.find((call) => call.sql.includes("UPDATE google_messages"));
  assert.ok(update, "classification update runs");
  assert.match(update.sql, /g\.classified_at IS NULL/);
  const rows = parseJson<Array<{ external_id: string; category: string }>>(String(update.params[2]));
  assert.deepEqual(
    rows.sort((a, b) => a.external_id.localeCompare(b.external_id)),
    [
      { external_id: "m1", category: "INTERVIEW" },
      { external_id: "m2", category: "OTHER" },
      { external_id: "m3", category: "RECRUITING" },
    ],
  );
  assert.ok(calls.some((call) => call.sql.includes("record_bot_audit_event")), "audit row written");
});

test("gmail sync classifies new mail once and reports the count", async () => {
  const master = "sync-classify-master";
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
        scopes: [GMAIL],
      }];
    }
    if (sql.includes("FROM google_messages") && sql.includes("classified_at IS NULL")) {
      return [
        { external_id: "m1", sender: "hr@acme.example", subject: "면접 안내", snippet: "" },
        { external_id: "m2", sender: "kim@acme.example", subject: "채용 문의", snippet: "" },
      ];
    }
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: master,
    GOOGLE_GMAIL_BETA_ENABLED: "true",
    AI_ORIGIN: "https://ai.test",
    AI_SHARED_SECRET: "s",
  };
  const res = await handle(
    new Request("https://core.example/api/v1/integrations/google/sync", {
      method: "POST",
      headers: { authorization: "Bearer t", "idempotency-key": "00000000-0000-4000-8000-0000000000c1" },
    }),
    env,
    { query, now: () => NOW, fetch: syncClassifyFetch },
  );
  assert.equal(res.status, 202);
  const body = parseJson<{ data: { result: { value: { classified?: number } } } }>(await res.text());
  assert.equal(body.data.result.value.classified, 2);
  const update = calls.find((call) => call.sql.includes("UPDATE google_messages AS g"));
  assert.ok(update);
  const rows = parseJson<Array<{ external_id: string; category: string }>>(String(update.params[2]));
  assert.deepEqual(
    rows.sort((a, b) => a.external_id.localeCompare(b.external_id)),
    [
      { external_id: "m1", category: "INTERVIEW" },
      { external_id: "m2", category: "RECRUITING" },
    ],
  );
});

test("gmail search filters by query and category, and read returns the Gmail body", async () => {
  const master = "gmail-read-master";
  const sealed = await encryptAes(await masterKey(master), "access-token", USER, "google");
  const integration = {
    user_id: USER,
    access_ciphertext: bytesToBase64(sealed.ciphertext),
    access_nonce: bytesToBase64(sealed.nonce),
    refresh_ciphertext: null,
    refresh_nonce: null,
    token_expires_at: null,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    scopes: [GMAIL],
  };
  const message = {
    id: "00000000-0000-4000-8000-0000000000aa",
    user_id: USER,
    external_id: "m1",
    thread_id: "t1",
    application_id: null,
    sender: "hr@acme.example",
    subject: "면접 안내",
    snippet: "내일 뵙겠습니다",
    received_at: "2026-12-18T00:00:00Z",
    mail_category: "INTERVIEW",
    classified_at: "2026-12-18T00:01:00Z",
    created_at: "2026-12-18T00:00:00Z",
  };
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM google_integrations")) {return [integration];}
    if (sql.includes("FROM google_messages") && sql.includes("id = $1")) {return [message];}
    if (sql.includes("FROM google_messages")) {return [message];}
    return null;
  });
  const env: CoreEnv = {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: master,
    GOOGLE_GMAIL_BETA_ENABLED: "true",
  };

  const list = await handle(
    new Request("https://core.example/api/v1/integrations/google/messages?q=%EB%A9%B4%EC%A0%91&category=INTERVIEW", {
      headers: { authorization: "Bearer t" },
    }),
    env,
    { query, now: () => NOW, fetch: gmailReadFetch },
  );
  assert.equal(list.status, 200);
  const listBody = parseJson<{ data: Array<{ mailCategory: string; classifiedAt: string }> }>(await list.text());
  assert.equal(listBody.data[0].mailCategory, "INTERVIEW");
  assert.equal(listBody.data[0].classifiedAt, "2026-12-18T00:01:00Z");
  const listQuery = calls.find((call) => call.sql.includes("FROM google_messages") && call.sql.includes("ILIKE"));
  assert.ok(listQuery, "search filters with ILIKE");
  assert.ok(listQuery.params.includes("INTERVIEW"));

  const read = await handle(
    new Request(`https://core.example/api/v1/integrations/google/messages/${message.id}`, {
      headers: { authorization: "Bearer t" },
    }),
    env,
    { query, now: () => NOW, fetch: gmailReadFetch },
  );
  assert.equal(read.status, 200);
  const readBody = parseJson<{ data: { body: string; bodyAvailable: boolean; mailCategory: string } }>(await read.text());
  assert.equal(readBody.data.body, "면접은 14시입니다");
  assert.equal(readBody.data.bodyAvailable, true);
  assert.equal(readBody.data.mailCategory, "INTERVIEW");
});