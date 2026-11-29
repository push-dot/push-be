// Employer email signup on a migrated Postgres (BILLING_PG_URL): a later signup for the same address
// closes the earlier code, and the code opens only the signup that mailed it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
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

test("only the newest signup code works, and the account takes that signup's name", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  const email = `owner-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const mails: Array<string> = [];
  let now = new Date();
  const deps = { query: pg!.query, now: () => now, mailer: { send: async (mail: { text: string }) => { mails.push(mail.text); } } };
  const signup = (displayName: string) =>
    handle(post("signup", { email, displayName, accountType: "EMPLOYER", agreeTerms: true }), env, deps);
  assert.equal((await signup("Intruder")).status, 202);
  assert.equal((await signup("Early")).status, 429);
  now = new Date(now.getTime() + 61_000);
  assert.equal((await signup("Owner")).status, 202);
  assert.equal(mails.length, 2);
  const stale = await handle(post("signup/code", { email, code: codeOf(mails[0]) }), env, deps);
  assert.equal(stale.status, 400);
  const checked = await handle(post("signup/code", { email, code: codeOf(mails[1]) }), env, deps);
  assert.equal(checked.status, 200, await checked.clone().text());
  const checkedBody: { data?: { token?: string } } = await checked.json();
  const password = `pw-${crypto.randomUUID()}`;
  const verified = await handle(post("verify", { token: checkedBody.data?.token, password }), env, deps);
  assert.equal(verified.status, 200, await verified.clone().text());
  const { rows } = await pg!.query("SELECT display_name FROM users WHERE lower(email) = lower($1)", [email]);
  assert.equal(rows[0]?.display_name, "Owner");
  resetLimits();
  assert.equal((await handle(post("login", { email, password }), env, deps)).status, 200);
  await pg!.query("DELETE FROM users WHERE lower(email) = lower($1)", [email]);
  await pg!.query("DELETE FROM contact_email_codes WHERE user_id IS NULL AND email = $1", [email]);
});
