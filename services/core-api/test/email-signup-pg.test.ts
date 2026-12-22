// Employer email signup on a migrated Postgres (BILLING_PG_URL): a later signup for the same address
// closes the earlier code, and the code opens only the signup that mailed it.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { livePg } from './parity/pg.ts';
import type { LivePg } from './parity/pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const env = { APP_ENV: "production", APP_WEB_ORIGIN: "https://web.example" };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const post = (path: string, body: unknown): Request => new Request("https://core.example/api/v1/auth/email/" + path, {
  method: "POST",
  headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
  body: JSON.stringify(body),
});

const codeOf = (text: string): string => text.match(/\d{6}/)?.[0] ?? "";

const nts = (async (input: RequestInfo | URL) => {
  const row = String(input instanceof Request ? input.url : input).includes("/validate") ? { valid: "01" } : { b_stt_cd: "01" };
  return new Response(JSON.stringify({ data: [row] }), { status: 200 });
}) as typeof fetch;

test("only the newest signup code works, and the account takes that signup's name", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  const email = `owner-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const mails: Array<string> = [];
  let now = new Date();
  const texts: Array<string> = [];
  // Random, not Date.now(): parallel tests in the same millisecond collided on the unique b_no/phone (409).
  const bNo = `7${String(randomInt(1e9)).padStart(9, "0")}`;
  const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
  const deps = {
    query: pg!.query, now: () => now, fetch: nts,
    mailer: { send: async (mail: { text: string }) => { mails.push(mail.text); } },
    sms: { send: async (_to: string, code: string) => { texts.push(code); } },
  };
  const stepEnv = { ...env, NTS_SERVICE_KEY: "nts-key" };
  const signup = (displayName: string) =>
    handle(post("signup", { email, displayName, accountType: "EMPLOYER", agreeTerms: true }), env, deps);
  const future = await handle(post("signup", { email, displayName: "Owner", accountType: "EMPLOYER", agreeTerms: true, termsVersion: "9.9" }), env, deps);
  assert.equal(future.status, 400);
  assert.equal(mails.length, 0, "a version nobody can agree to is refused before a mail goes out");
  assert.equal((await signup("Intruder")).status, 202);
  assert.equal((await signup("Early")).status, 429);
  now = new Date(now.getTime() + 61_000);
  // The newest text is published today: the account must keep the version its screen showed.
  const published = { ...env, TERMS_1_4_PUBLISHED_ON: new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10) };
  assert.equal((await handle(post("signup", { email, displayName: "Owner", accountType: "EMPLOYER", agreeTerms: true, termsVersion: NEWEST_TERMS_VERSION }), published, deps)).status, 202);
  assert.equal(mails.length, 2);
  const stale = await handle(post("signup/code", { email, code: codeOf(mails[0]) }), env, deps);
  assert.equal(stale.status, 400);
  const checked = await handle(post("signup/code", { email, code: codeOf(mails[1]) }), env, deps);
  assert.equal(checked.status, 200, await checked.clone().text());
  const checkedBody: { data?: { token?: string } } = await checked.json();
  const token = checkedBody.data?.token;
  const password = `pw-${crypto.randomUUID()}`;
  assert.equal((await handle(post("verify", { token, password }), stepEnv, deps)).status, 409);
  const business = await handle(post("signup/business", { token, bNo, startDt: "20200101", pNm: "김대표", bNm: "푸시 테스트" }), stepEnv, deps);
  assert.equal(business.status, 200, await business.clone().text());
  assert.equal((await handle(post("signup/phone/send", { token, phone }), stepEnv, deps)).status, 202);
  const phoned = await handle(post("signup/phone", { token, phone, code: texts[0] }), stepEnv, deps);
  assert.equal(phoned.status, 200, await phoned.clone().text());
  const verified = await handle(post("verify", { token, password }), stepEnv, deps);
  assert.equal(verified.status, 200, await verified.clone().text());
  const { rows } = await pg!.query(
    "SELECT (SELECT terms_version FROM user_consents k WHERE k.user_id = u.id) AS terms_version, u.display_name, u.is_employer, u.phone, m.role, c.b_no, c.verified_at, c.representative_name FROM users u JOIN company_members m ON m.user_id = u.id JOIN companies c ON c.id = m.company_id WHERE lower(u.email) = lower($1)",
    [email]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].display_name, "Owner");
  assert.equal(rows[0].terms_version, NEWEST_TERMS_VERSION);
  assert.equal(rows[0].is_employer, true);
  assert.equal(rows[0].role, "ADMIN");
  assert.equal(rows[0].phone, phone);
  assert.equal(rows[0].b_no, bNo);
  assert.ok(rows[0].verified_at);
  assert.equal(rows[0].representative_name, "김대표");
  resetLimits();
  assert.equal((await handle(post("login", { email, password }), env, deps)).status, 200);
  await pg!.query("DELETE FROM companies WHERE b_no = $1", [bNo]);
  await pg!.query("DELETE FROM users WHERE lower(email) = lower($1)", [email]);
  await pg!.query("DELETE FROM contact_email_codes WHERE user_id IS NULL AND email = $1", [email]);
});
