import assert from "node:assert/strict";
import { test } from "node:test";

import { USER, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const INTERNAL = "internal-secret";
const MASTER = "parity-master-key";
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const DOMAIN = "saramin.co.kr";
const MINUTE = 60 * 1000;

type Mail = { id: string; from: string; internalDate: number; subject?: string; text?: string; html?: string };
type MailPayload = {
  headers: Array<{ name: string; value: string }>; mimeType?: string; body?: { data: string };
};
type ResponseBody = { data?: { code?: string; link?: string }; error?: { code?: string } };

const userRow = () => ({
  id: USER, display_name: "Ada", locale: "ko", plan: "FREE", subscription_status: "NONE",
  stripe_customer_id: null, period_ends_at: null, created_at: "2026-10-01T00:00:00Z",
  is_employer: false, email: "ada@example.test", provider: "google", company_id: null, company_role: null,
});

const setup = async (opts: {
  flag?: boolean; method?: string; scopes?: Array<string>; mails?: Array<Mail>; ids?: Array<string>; since?: string;
} = {}) => {
  const { handle } = await import("../src/handler.ts");
  const { bytesToBase64, encryptAes, masterKey } = await import("../src/crypto.ts");
  const sealed = await encryptAes(await masterKey(MASTER), "access-token", USER, "google");
  const mails = new Map((opts.mails ?? []).map((mail) => [mail.id, mail]));
  const ids = opts.ids ?? [...mails.keys()];
  const fetched: Array<string> = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/messages")) {
      assert.equal(url.searchParams.get("maxResults"), "3");
      assert.equal(url.searchParams.get("q"), `from:${DOMAIN} newer_than:1h`);
      return Response.json({ messages: ids.map((id) => ({ id })) });
    }
    const match = url.pathname.match(/\/messages\/([^/]+)$/);
    if (!match) {return new Response("{}", { status: 404 });}
    const id = decodeURIComponent(match[1]);
    const mail = mails.get(id);
    if (!mail) {return new Response("{}", { status: 404 });}
    if (url.searchParams.get("format") === "metadata") {
      return Response.json({
        id, internalDate: String(mail.internalDate),
        payload: { headers: [{ name: "From", value: mail.from }] },
      });
    }
    fetched.push(id);
    const payload: MailPayload = { headers: [{ name: "Subject", value: mail.subject ?? "" }] };
    if (mail.html !== undefined) {
      payload.mimeType = "text/html";
      payload.body = { data: Buffer.from(mail.html).toString("base64url") };
    } else {
      payload.mimeType = "text/plain";
      payload.body = { data: Buffer.from(mail.text ?? "").toString("base64url") };
    }
    return Response.json({ id, snippet: "", payload });
  };
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM users") && sql.includes("display_name")) {return [userRow()];}
    if (sql.includes("FROM site_logins")) {return [{ method: opts.method ?? "google" }];}
    if (sql.includes("FROM google_integrations")) {
      return [{
        user_id: USER, access_ciphertext: bytesToBase64(sealed.ciphertext), access_nonce: bytesToBase64(sealed.nonce),
        refresh_ciphertext: null, refresh_nonce: null, scopes: opts.scopes ?? [GMAIL], token_expires_at: null,
        gmail_history_id: null, calendar_sync_token: null, last_synced_at: null,
        created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z",
      }];
    }
    return null;
  });
  const env = {
    APP_ENV: "production", INTERNAL_API_SECRET: INTERNAL, GOOGLE_CLIENT_ID: "c", GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER, GOOGLE_GMAIL_BETA_ENABLED: opts.flag === false ? undefined : "true",
  };
  const request = new Request(`https://core.example/api/v1/internal/vault/sites/${DOMAIN}/verification-code`, {
    method: "POST",
    headers: { "x-push-internal-secret": INTERNAL, "x-push-act-as": USER, "content-type": "application/json" },
    body: JSON.stringify({ since: opts.since ?? "2026-10-20T23:50:00Z" }),
  });
  const res = await handle(request, env, { query, now: () => NOW, fetch: fetchImpl });
  const text = await res.text();
  let body: ResponseBody = {};
  try { body = JSON.parse(text); } catch { /* asserted below */ }
  return { res, body, text, fetched, calls };
};

const recent = (minutes: number): number => NOW.getTime() - minutes * MINUTE;

test("flag off is 404", async () => {
  const { res, body } = await setup({ flag: false });
  assert.equal(res.status, 404);
  assert.equal(body.error?.code, "NOT_FOUND");
});

test("a password site is 403 METHOD_NOT_GOOGLE", async () => {
  const { res, body } = await setup({ method: "password" });
  assert.equal(res.status, 403);
  assert.equal(body.error?.code, "METHOD_NOT_GOOGLE");
});

test("a Google account without the gmail scope is 409 GMAIL_NOT_CONNECTED", async () => {
  const { res, body } = await setup({ scopes: [] });
  assert.equal(res.status, 409);
  assert.equal(body.error?.code, "GMAIL_NOT_CONNECTED");
});

test("mail from another domain is ignored and its body is never fetched", async () => {
  const { res, body, fetched } = await setup({
    mails: [{ id: "m1", from: "No Reply <no-reply@evil.test>", internalDate: recent(5), text: "인증번호 123456" }],
  });
  assert.equal(res.status, 404);
  assert.equal(body.error?.code, "NO_VERIFICATION_MAIL");
  assert.deepEqual(fetched, []);
});

test("mail older than fifteen minutes is ignored", async () => {
  const { res, body, fetched } = await setup({
    mails: [{ id: "m1", from: "no-reply@saramin.co.kr", internalDate: recent(16), text: "인증번호 123456" }],
  });
  assert.equal(res.status, 404);
  assert.equal(body.error?.code, "NO_VERIFICATION_MAIL");
  assert.deepEqual(fetched, []);
});

test("mail older than since is ignored even inside fifteen minutes", async () => {
  const { res, body, fetched } = await setup({
    since: "2026-10-20T23:58:00Z",
    mails: [{ id: "m1", from: "no-reply@saramin.co.kr", internalDate: recent(10), text: "인증번호 123456" }],
  });
  assert.equal(res.status, 404);
  assert.equal(body.error?.code, "NO_VERIFICATION_MAIL");
  assert.deepEqual(fetched, []);
});

test("the code is extracted and no subject or body is returned", async () => {
  const subject = "사라민 인증번호 안내";
  const text = "고객님의 인증번호는 123456 입니다.";
  const { res, body, text: raw, fetched } = await setup({
    mails: [{ id: "m1", from: "Saramin <no-reply@mail.saramin.co.kr>", internalDate: recent(5), subject, text }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(body.data, { code: "123456" });
  assert.deepEqual(fetched, ["m1"]);
  assert.ok(!raw.includes(subject));
  assert.ok(!raw.includes(text));
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("an uppercase alphanumeric code near verification is extracted", async () => {
  const { res, body } = await setup({
    mails: [{ id: "m1", from: "no-reply@saramin.co.kr", internalDate: recent(5), text: "Your verification code is ABC123" }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(body.data, { code: "ABC123" });
});

test("the first same-site https link is extracted, other hosts are skipped", async () => {
  const { res, body } = await setup({
    mails: [{
      id: "m1", from: "no-reply@saramin.co.kr", internalDate: recent(5),
      html: '<p>확인 <a href="https://evil.test/steal">x</a> <a href="https://login.saramin.co.kr/verify?token=abc">ok</a></p>',
    }],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(body.data, { link: "https://login.saramin.co.kr/verify?token=abc" });
});

test("a link on another host is not returned", async () => {
  const { res, body } = await setup({
    mails: [{ id: "m1", from: "no-reply@saramin.co.kr", internalDate: recent(5), text: "https://evil.test/verify" }],
  });
  assert.equal(res.status, 404);
  assert.equal(body.error?.code, "NO_VERIFICATION_MAIL");
});

test("only the newest matching message body is fetched", async () => {
  const { res, body, fetched } = await setup({
    ids: ["old", "new"],
    mails: [
      { id: "old", from: "no-reply@saramin.co.kr", internalDate: recent(8), text: "인증번호 111111" },
      { id: "new", from: "no-reply@saramin.co.kr", internalDate: recent(2), text: "인증번호 222222" },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(body.data, { code: "222222" });
  assert.deepEqual(fetched, ["new"]);
});