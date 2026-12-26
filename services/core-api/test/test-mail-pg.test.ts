// Kept mails on a migrated Postgres (BILLING_PG_URL): each walk ends with the code or link read from test_mails.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { after, before, test } from "node:test";

import { businessCheckDigit, purgeTestMails } from "../src/mail/test-mail.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = URL_ ? false : "set BILLING_PG_URL to a migrated Postgres";
const env = { APP_ENV: "development", TEST_MAIL_KEEP: "true", APP_WEB_ORIGIN: "https://web.example", RESEND_API_KEY: "key", NTS_SERVICE_KEY: "nts-key" };
const domain = `${crypto.randomUUID().slice(0, 8)}.push-test.invalid`;
const owner = `owner@${domain}`;
const password = `pw-${crypto.randomUUID()}`;
const madeUpPhone = `+82100000${String(randomInt(1e4)).padStart(4, "0")}`;
const madeUpStem = `000${String(randomInt(1e6)).padStart(6, "0")}`;
const madeUpBusiness = `${madeUpStem}${(businessCheckDigit(madeUpStem) + 1) % 10}`;

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("DELETE FROM companies WHERE id IN (SELECT company_id FROM company_members m JOIN users u ON u.id = m.user_id WHERE u.email LIKE $1)", [`%@${domain}`]);
  await db.pg.query("DELETE FROM users WHERE email LIKE $1", [`%@${domain}`]);
  await db.pg.query("DELETE FROM test_mails WHERE address LIKE $1 OR address = $2", [`%${domain}`, madeUpPhone]);
  await db.close();
});

const texts: Array<string> = [];
const outer = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  assert.ok(!url.includes("resend"), "a made-up address reached Resend");
  const row = url.includes("/validate") ? { valid: "01" } : { b_stt_cd: "01" };
  return new Response(JSON.stringify({ data: [row] }));
}) as typeof fetch;
const sms = { send: async (_to: string, code: string) => { texts.push(code); } };

const anonymous: Person = { id: crypto.randomUUID(), plan: "FREE" };

const call = async (user: Person, path: string, body?: unknown, status = 200, method = "POST") => {
  assert.ok(db);
  const answer = await db.call(user, method, path, body, { fetch: outer, sms }, { env });
  assert.equal(answer.status, status, `${path} ${JSON.stringify(answer.body)}`);
  return answer;
};

const kept = async (address: string, pattern: RegExp): Promise<string> => {
  const found = await db?.pg.query("SELECT body FROM test_mails WHERE address = $1 ORDER BY created_at DESC LIMIT 1", [address]);
  const value = pattern.exec(String(found?.rows[0]?.body ?? ""))?.[1];
  assert.ok(value, `no kept mail for ${address}`);
  return value;
};

const userOf = async (email: string): Promise<Person> => {
  const found = await db?.pg.query("SELECT u.id, m.company_id FROM users u LEFT JOIN company_members m ON m.user_id = u.id WHERE u.email = $1", [email]);
  const row = found?.rows[0];
  assert.ok(row, email);
  return { id: String(row.id), plan: "FREE", companyId: row.company_id ? String(row.company_id) : undefined };
};

test("sign-up of a company account by mail code", { skip }, async () => {
  await call(anonymous, "/auth/email/signup", { email: owner, displayName: "Owner", accountType: "EMPLOYER", agreeTerms: true }, 202);
  const code = await kept(owner, /(\d{6})/);
  const token = String((await call(anonymous, "/auth/email/signup/code", { email: owner, code })).data.token);
  const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
  await call(anonymous, "/auth/email/signup/business", { token, bNo: `7${String(randomInt(1e9)).padStart(9, "0")}`, startDt: "20200101", pNm: "김대표", bNm: "푸시 테스트" });
  await call(anonymous, "/auth/email/signup/phone/send", { token, phone }, 202);
  await call(anonymous, "/auth/email/signup/phone", { token, phone, code: texts[0] });
  await call(anonymous, "/auth/email/verify", { token, password });
  assert.ok((await userOf(owner)).companyId);
});

const unreachable = (async () => assert.fail("an outside service was called")) as typeof fetch;
const noSms = { send: async () => assert.fail("the sms sender was called") };

test("sign-up of a company account with made-up numbers needs no outside service", { skip }, async () => {
  assert.ok(db);
  const walk = async (email: string, path: string, body: unknown, status = 200) => {
    assert.ok(db);
    const answer = await db.call(anonymous, "POST", path, body, { fetch: unreachable, sms: noSms }, { env });
    assert.equal(answer.status, status, `${email} ${path} ${JSON.stringify(answer.body)}`);
    return answer;
  };
  const start = async (email: string): Promise<string> => {
    await walk(email, "/auth/email/signup", { email, displayName: "Owner", accountType: "EMPLOYER", agreeTerms: true }, 202);
    return String((await walk(email, "/auth/email/signup/code", { email, code: await kept(email, /(\d{6})/) })).data.token);
  };
  const business = { bNo: madeUpBusiness, startDt: "20200101", pNm: "김대표", bNm: "푸시 테스트" };
  const email = `made-up@${domain}`;
  const token = await start(email);
  await walk(email, "/auth/email/signup/business", { token, ...business });
  await walk(email, "/auth/email/signup/phone/send", { token, phone: madeUpPhone }, 202);
  await walk(email, "/auth/email/signup/phone", { token, phone: madeUpPhone, code: await kept(madeUpPhone, /(\d{6})/) });
  await walk(email, "/auth/email/verify", { token, password });
  await walk(email, "/auth/email/login", { email, password });
  const found = await db.pg.query("SELECT c.b_no, m.role FROM users u JOIN company_members m ON m.user_id = u.id JOIN companies c ON c.id = m.company_id WHERE u.email = $1", [email]);
  assert.deepEqual(found.rows, [{ b_no: madeUpBusiness, role: "ADMIN" }]);
  const second = `made-up-2@${domain}`;
  const refused = await walk(second, "/auth/email/signup/business", { token: await start(second), ...business }, 409);
  assert.match(JSON.stringify(refused.body), /COMPANY_EXISTS/);
});

test("password reset by link and sign-in with the new password", { skip }, async () => {
  const next = `pw-${crypto.randomUUID()}`;
  await call(anonymous, "/auth/email/password-reset", { email: owner }, 202);
  const token = decodeURIComponent(await kept(owner, /token=(\S+)/));
  await call(anonymous, "/auth/email/password-reset/confirm", { token, password: next }, 204);
  await call(anonymous, "/auth/email/login", { email: owner, password: next });
});

test("change of the contact mail", { skip }, async () => {
  assert.ok(db);
  const person = await db.person("FREE");
  const email = `contact@${domain}`;
  await call(person, "/me/contact/email/send", { email }, 202);
  await call(person, "/me/contact/email", { email, code: await kept(email, /(\d{6})/) });
  const found = await db.pg.query("SELECT contact_email FROM users WHERE id = $1", [person.id]);
  assert.equal(found.rows[0]?.contact_email, email);
});

test("invitation of a member and its acceptance by the invited person", { skip }, async () => {
  assert.ok(db);
  const admin = await userOf(owner);
  const email = `member@${domain}`;
  await db.pg.query("UPDATE companies SET plan = 'PRO' WHERE id = $1", [admin.companyId]);
  await call(admin, "/companies/me/invites", { email }, 201);
  const token = await kept(email, /\/invites\/(\S+)/);
  await call(anonymous, `/companies/invites/${token}`, undefined, 200, "GET");
  // No sign-up route makes a company account without a company for a made-up address, so this one is inserted.
  const invited: Person = { id: crypto.randomUUID(), plan: "FREE" };
  await db.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, is_employer, email) VALUES ($1::uuid, 'test', $1::uuid::text, 'invited', true, $2)", [invited.id, email]);
  await call({ ...invited, companyId: admin.companyId }, `/companies/invites/${token}/accept`, undefined, 204);
  assert.equal((await userOf(email)).companyId, admin.companyId);
});

test("a row older than one hour is gone after the next insert and after the hourly job", { skip }, async () => {
  assert.ok(db);
  const old = async (): Promise<string> => {
    const id = crypto.randomUUID();
    await db?.pg.query("INSERT INTO test_mails (id, address, subject, body, created_at) VALUES ($1, $2, 's', 'b', now() - interval '61 minutes')", [id, `old@${domain}`]);
    return id;
  };
  const has = async (id: string): Promise<boolean> => (await db?.pg.query("SELECT 1 FROM test_mails WHERE id = $1", [id]))?.rowCount === 1;
  const first = await old();
  await call(anonymous, "/auth/email/password-reset", { email: owner }, 202);
  assert.equal(await has(first), false);
  const second = await old();
  await purgeTestMails(db.pg.query);
  assert.equal(await has(second), false);
});

test("a later run of the recorded access grants shows no text of a kept mail", { skip }, async () => {
  assert.ok(db?.pg.transaction);
  const undo = new Error("undo");
  await assert.rejects(db.pg.transaction(async (q) => {
    await q("SELECT access.refresh_grants()");
    const seen = await q("SELECT has_column_privilege('access_reader', 'test_mails', 'body', 'SELECT') AS body, has_column_privilege('access_reader', 'test_mails', 'address', 'SELECT') AS address");
    assert.deepEqual(seen.rows[0], { body: false, address: false });
    throw undo;
  }), undo);
});
