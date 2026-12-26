// A new password is refused when it is very common or is the email address. Real routes on a migrated Postgres
// (BILLING_PG_URL); outside services are fakes.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { COMMON_PASSWORDS } from "../src/mail/common-passwords.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { hashPassword } from "../src/mail/password.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", APP_WEB_ORIGIN: "https://web.example", AI_SHARED_SECRET: "test-secret", NTS_SERVICE_KEY: "nts-key" };
const GOOD = `pw-${randomUUID()}`;

let db: BotsPg | undefined;
const emails: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("DELETE FROM users WHERE email = ANY($1::text[])", [emails]);
  await db.close();
});

/** A company address whose part before the @ is long enough to be a password. */
const address = (): string => { const email = `owner-${randomUUID().slice(0, 8)}@pw-rule.test`; emails.push(email); return email; };

const mails: Array<string> = [];
const texts: Array<string> = [];
const nts = (async (input: RequestInfo | URL) => {
  const row = String(input instanceof Request ? input.url : input).includes("/validate") ? { valid: "01" } : { b_stt_cd: "01" };
  return new Response(JSON.stringify({ data: [row] }), { status: 200 });
}) as typeof fetch;
const fakes: Partial<Deps> = {
  fetch: nts,
  mailer: { send: async (mail: Mail) => { mails.push(mail.text); } },
  sms: { send: async (_to: string, code: string) => { texts.push(code); } },
};

type Data = { token?: string };
type Form = { [field: string]: string | boolean | undefined };
type Reply = { status: number; code: string; field: string; data: Data };
const post = async (path: string, body: unknown, key: string = randomUUID()): Promise<Reply> => {
  resetLimits();
  const res = await handle(new Request("https://core.example/api/v1/auth/email/" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`, "idempotency-key": key },
    body: JSON.stringify(body),
  }), ENV, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), ...fakes });
  const text = await res.text();
  const json: { data?: Data; error?: { code?: string; details?: { field?: string } } } = text ? JSON.parse(text) : {};
  return { status: res.status, code: json.error?.code ?? "", field: json.error?.details?.field ?? "", data: json.data ?? {} };
};

const refused = async (path: string, form: Form, email: string, key?: string): Promise<void> => {
  const local = email.slice(0, email.indexOf("@"));
  for (const [password, code] of [
    ["password123", "PASSWORD_COMMON"], ["PassWord123", "PASSWORD_COMMON"],
    ["        ", "PASSWORD_COMMON"], ["\t\u3000\u00a0     ", "PASSWORD_COMMON"],
    [email, "PASSWORD_IS_EMAIL"], [email.toUpperCase(), "PASSWORD_IS_EMAIL"],
    [local, "PASSWORD_IS_EMAIL"], [local.toUpperCase(), "PASSWORD_IS_EMAIL"],
  ]) {
    const res = await post(path, { ...form, password }, key);
    assert.deepEqual([res.status, res.code, res.field], [400, code, "password"], password);
  }
};

/** A company signup with every step before the password done. */
const readyToVerify = async (email: string): Promise<string> => {
  assert.equal((await post("signup", { email, displayName: "Ada", accountType: "EMPLOYER", agreeTerms: true })).status, 202);
  const checked = await post("signup/code", { email, code: mails.at(-1)?.match(/\d{6}/)?.[0] });
  const token = String(checked.data.token);
  const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
  const business = await post("signup/business", { token, bNo: `7${String(randomInt(1e9)).padStart(9, "0")}`, startDt: "20200101", pNm: "김대표", bNm: "푸시 테스트" });
  assert.equal(business.status, 200, business.code);
  assert.equal((await post("signup/phone/send", { token, phone })).status, 202);
  assert.equal((await post("signup/phone", { token, phone, code: texts.at(-1) })).status, 200);
  return token;
};

test("the list of common passwords is lower case, sorted, without doubles", () => {
  const list = [...COMMON_PASSWORDS];
  assert.ok(list.length >= 200 && list.length <= 300, String(list.length));
  assert.deepEqual(list, [...new Set(list.map((word) => word.toLowerCase()))].sort());
  assert.deepEqual(list.filter((word) => word.length < 8 || word.length > 128), []);
});

test("company signup refuses such a password and keeps the link, also for the same request key", skip, async () => {
  const email = address();
  const token = await readyToVerify(email);
  const key = randomUUID();
  await refused("verify", { token }, email, key);
  const done = await post("verify", { token, password: GOOD }, key);
  assert.equal(done.status, 200, done.code);
});

test("invitation signup refuses such a password and keeps the invitation", skip, async () => {
  const boss = await db!.employer("암호 회사", address());
  await db!.pg.query("UPDATE companies SET plan = 'ULTRA' WHERE id = $1", [boss.companyId]);
  const email = address();
  const links: Array<string> = [];
  const invited = await db!.call(boss, "POST", "/companies/me/invites", { email },
    { mailer: { send: async (mail: Mail) => { links.push(/\/invites\/([^\s"<]+)/.exec(mail.text)?.[1] ?? ""); } } });
  assert.equal(invited.status, 201);
  const form = { token: links.at(-1), displayName: "초대 받은 사람", agreeTerms: true, termsVersion: TERMS_VERSION };
  const key = randomUUID();
  await refused("signup/invite", form, email, key);
  const done = await post("signup/invite", { ...form, password: GOOD }, key);
  assert.equal(done.status, 200, done.code);
});

test("password reset refuses such a password and keeps the link", skip, async () => {
  const email = address();
  await db!.pg.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email, email_verified_at, password_hash) VALUES ($1::uuid, 'email', $2, 'Ada', true, $2, now(), $3)",
    [randomUUID(), email, await hashPassword("password123")]);
  // Signing in with a password set before the rule is not checked against it.
  assert.equal((await post("login", { email, password: "password123" })).status, 200);
  assert.equal((await post("password-reset", { email })).status, 202);
  const token = /reset\?token=([A-Za-z0-9_-]+)/.exec(mails.at(-1) ?? "")?.[1];
  assert.ok(token, mails.at(-1));
  const key = randomUUID();
  await refused("password-reset/confirm", { token }, email, key);
  // Spaces among other characters are fine.
  assert.equal((await post("password-reset/confirm", { token, password: `  ${GOOD}  ` }, key)).status, 204);
});
