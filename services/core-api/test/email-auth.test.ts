import assert from "node:assert/strict";
import { mock, test } from "node:test";

import type { DbValue, Row as DbRow } from "../src/db.ts";
import type { Json } from "../src/json.ts";
import { pkceChallenge } from "../src/crypto.ts";
import { handle } from '../src/handler.ts';
import { sha256Hex } from "../src/http.ts";
import type { CoreEnv, Deps } from '../src/handler.ts';
import { createMailer } from "../src/mail/mailer.ts";
import { hashPassword, verifyPassword } from "../src/mail/password.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";

const NOW = new Date("2026-10-21T00:00:00Z");
const EMAIL = "a@push.app";
const PASSWORD = `pw-${crypto.randomUUID()}`;

type Row = DbRow;

// A bound parameter is stored in a fake row, so it is a column value; undefined is how the driver sends NULL.
const toDbValue = (value: unknown): DbValue => (isDbValue(value) ? value : null);
const isDbValue = (value: unknown): value is DbValue =>
  value === null || ["string", "number", "boolean", "object"].includes(typeof value);
type Call = { sql: string; params: Array<unknown> };
type Mail = { to: string; subject: string; text: string; html: string };

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  MANAGED_AI: "1",
  GOOGLE_CLIENT_ID: "gid",
  GOOGLE_CLIENT_SECRET: "gsec",
  GITHUB_CLIENT_ID: "hid",
  GITHUB_CLIENT_SECRET: "hsec",
  ...extra,
});

const post = (path: string, body: unknown, headers?: Record<string, string>): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

const signupBody = (extra: Record<string, Json | undefined> = {}) => ({
  email: EMAIL,
  accountType: "EMPLOYER",
  displayName: "Ada",
  agreeTerms: true,
  ...extra,
});

const userRow = (extra: Row = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  provider: "email",
  provider_subject: EMAIL,
  display_name: "Ada",
  locale: "ko",
  created_at: NOW.toISOString(),
  email: EMAIL,
  email_verified_at: NOW.toISOString(),
  is_employer: false,
  password_hash: "x",
  plan: "FREE",
  subscription_status: "NONE",
  stripe_customer_id: null,
  period_ends_at: null,
  company_id: null,
  company_role: null,
  ...extra,
});

const createDb = () => {
  const users: Array<Row> = [];
  const signups: Array<Row> = [];
  const tokens: Array<Row> = [];
  const consents: Array<Row> = [];
  const refresh: Array<Row> = [];
  const access: Array<Row> = [];
  const states: Array<Row> = [];
  const codes: Array<Row> = [];
  const mailCodes: Array<Row> = [];
  const phoneCodes: Array<Row> = [];
  const companies: Array<Row> = [];
  const members: Array<Row> = [];
  const sqls: Array<Call> = [];
  const signupById = (id: DbValue): Row | undefined => signups.find((row) => row.id === id);

  const signupCodes = (email: DbValue, purpose: DbValue) =>
    mailCodes.filter((row) => row.user_id === null && row.email === email && row.purpose === purpose);
  const newest = (rows: Array<Row>) => [...rows].sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)))[0];

  const byEmail = (email: unknown): Row | undefined =>
    users.find((row) => String(row.email).toLowerCase() === String(email).toLowerCase());

  const query: Deps["query"] = async (sql, rawParams = []) => {
    sqls.push({ sql, params: rawParams });
    const params = rawParams.map(toDbValue);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("deletion_requested_at") && !sql.includes("INSERT INTO refresh_tokens")) {return { rows: [], rowCount: 1 };}
    if (sql.startsWith("UPDATE email_signups SET email_verified_at")) {
      const row = signupById(params[0]);
      if (row) {row.email_verified_at = params[1];}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE email_signups SET b_no")) {
      const row = signupById(params[0]);
      if (row) {Object.assign(row, { b_no: params[1], company_name: params[2], legal_name: params[3], representative_name: params[4], business_verified_at: params[5] });}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE email_signups SET phone = $2")) {
      const row = signupById(params[0]);
      if (row) {Object.assign(row, { phone: params[1], phone_verified_at: null });}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE email_signups SET phone_verified_at")) {
      const row = signupById(params[0]);
      if (row && row.phone === params[2]) {row.phone_verified_at = params[1];}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT id FROM companies WHERE b_no")) {
      const row = companies.find((item) => item.b_no === params[0]);
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT sent_at FROM phone_codes")) {
      const row = newest(phoneCodes.filter((item) => item.phone === params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE phone_codes SET consumed_at = $2 WHERE phone")) {
      for (const row of phoneCodes) {if (row.phone === params[0]) {row.consumed_at ??= params[1];}}
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO phone_codes")) {
      phoneCodes.push({ id: params[0], phone: params[1], code_hash: params[2], expires_at: params[3], attempts: 0, sent_at: params[4], consumed_at: null });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT id, code_hash, expires_at, attempts FROM phone_codes")) {
      const row = newest(phoneCodes.filter((item) => item.phone === params[0] && item.consumed_at === null));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE phone_codes SET attempts")) {
      const row = phoneCodes.find((item) => item.id === params[0] && item.consumed_at === null);
      if (!row) {return { rows: [], rowCount: 0 };}
      row.attempts = Number(row.attempts) + 1;
      return { rows: [{ attempts: row.attempts }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE phone_codes SET consumed_at = $2 WHERE id")) {
      const row = phoneCodes.find((item) => item.id === params[0] && item.consumed_at === null);
      if (!row) {return { rows: [], rowCount: 0 };}
      row.consumed_at = params[1];
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.startsWith("WITH u AS (")) {
      const [userId, email, displayName, now, passwordHash, phone, companyId, bNo, name, legalName, representative, reference, terms, agreedAt] = params;
      if (byEmail(email)) {throw Object.assign(new Error("duplicate key"), { code: "23505" });}
      if (companies.some((item) => item.b_no === bNo)) {throw Object.assign(new Error("duplicate key"), { code: "23505" });}
      users.push(userRow({ id: userId, email, provider_subject: email, display_name: displayName, created_at: now, email_verified_at: now, is_employer: true, password_hash: passwordHash, phone, company_id: companyId, company_role: "ADMIN" }));
      companies.push({ id: companyId, b_no: bNo, name, verified_at: now, legal_name: legalName, representative_name: representative });
      members.push({ company_id: companyId, user_id: userId, role: "ADMIN", created_at: now });
      consents.push({ user_id: userId, reference_data: reference, updated_at: now, terms_version: terms, age14_at: agreedAt, service_terms_at: agreedAt, privacy_at: agreedAt });
      return { rows: [{ user_id: userId }], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO contact_email_codes")) {
      const [id, userId, email, codeHash, expiresAt, sentAt, purpose] = params;
      mailCodes.push({ id, user_id: userId, email, code_hash: codeHash, expires_at: expiresAt, attempts: 0, sent_at: sentAt, consumed_at: null, purpose });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT sent_at FROM contact_email_codes WHERE user_id IS NULL AND email = $1")) {
      const row = newest(signupCodes(params[0], params[1]));
      return { rows: row ? [{ sent_at: row.sent_at }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE contact_email_codes SET consumed_at = $2 WHERE user_id IS NULL AND email = $1")) {
      for (const row of signupCodes(params[0], params[2])) {row.consumed_at ??= params[1];}
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT id, email, code_hash, expires_at, attempts FROM contact_email_codes WHERE user_id IS NULL AND email = $1")) {
      const row = newest(signupCodes(params[0], params[1]).filter((item) => item.consumed_at === null));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE contact_email_codes SET attempts")) {
      const row = mailCodes.find((item) => item.id === params[0] && Number(item.attempts) < Number(params[1]) && item.consumed_at === null);
      if (!row) {return { rows: [], rowCount: 0 };}
      row.attempts = Number(row.attempts) + 1;
      return { rows: [{ attempts: row.attempts }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE contact_email_codes SET consumed_at = $2 WHERE id = $1")) {
      const row = mailCodes.find((item) => item.id === params[0] && item.consumed_at === null);
      if (!row) {return { rows: [], rowCount: 0 };}
      row.consumed_at = params[1];
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT id FROM email_signups WHERE id = $1")) {
      const row = signups.find((item) => item.id === params[0]);
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO email_signups")) {
      const [id, email, isEmployer, displayName, consent, createdAt] = params;
      signups.push({
        id, email, password_hash: null, is_employer: isEmployer,
        display_name: displayName, consent_reference: consent, created_at: createdAt,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.startsWith("DELETE FROM email_tokens")) {
      for (let i = tokens.length - 1; i >= 0; i--) {
        if (tokens[i].signup_id === params[0]) {tokens.splice(i, 1);}
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("WITH revoked AS (DELETE FROM email_tokens")) {
      for (let i = tokens.length - 1; i >= 0; i--) {
        const row = tokens[i];
        const owned = ((params[1] !== null && params[1] !== undefined) && row.user_id === params[1]) || ((params[2] !== null && params[2] !== undefined) && row.signup_id === params[2]);
        if (owned && row.kind === params[3] && (row.used_at === null || row.used_at === undefined)) {tokens.splice(i, 1);}
      }
    }
    if (sql.startsWith("DELETE FROM email_signups")) {
      const gone = signups.filter((row) => String(row.email).toLowerCase() === String(params[0]).toLowerCase());
      for (const row of gone) {signups.splice(signups.indexOf(row), 1);}
      return { rows: [], rowCount: gone.length };
    }
    if (sql.startsWith("INSERT INTO email_tokens") || sql.startsWith("WITH revoked AS (DELETE FROM email_tokens")) {
      tokens.push({
        id: params[0], user_id: params[1], signup_id: params[2], kind: params[3],
        token_hash: params[4], expires_at: params[5], used_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT expires_at FROM email_tokens") && sql.includes("kind = 'VERIFY'")) {
      const rows = tokens.filter((row) => row.signup_id === params[0] && row.kind === "VERIFY");
      rows.sort((a, b) => String(b.expires_at).localeCompare(String(a.expires_at)));
      const newest = rows[0];
      return { rows: newest ? [{ expires_at: newest.expires_at }] : [], rowCount: newest ? 1 : 0 };
    }
    if (sql.includes("email_tokens") && sql.includes("email_signups")) {
      const token = tokens.find((row) => row.token_hash === params[0] && row.kind === "VERIFY");
      if (!token) {return { rows: [], rowCount: 0 };}
      const signup = signups.find((row) => row.id === token.signup_id);
      if (!signup) {return { rows: [], rowCount: 0 };}
      return {
        rows: [{
          ...signup,
          id: token.id,
          used_at: token.used_at,
          expires_at: token.expires_at,
          signup_id: token.signup_id,
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("email_tokens") && sql.includes("'RESET'")) {
      const token = tokens.find((row) => row.token_hash === params[0] && row.kind === "RESET");
      return { rows: token ? [token] : [], rowCount: token ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE email_tokens")) {
      const token = tokens.find((row) => row.id === params[0] && (row.used_at === null || row.used_at === undefined));
      if (!token) {return { rows: [], rowCount: 0 };}
      token.used_at = params[1];
      return { rows: [{ id: token.id }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT user_id FROM user_identities")) {return { rows: [], rowCount: 0 };}
    if (sql.startsWith("INSERT INTO user_identities")) {return { rows: [{ user_id: params[0] }], rowCount: 1 };}
    if (sql.startsWith("INSERT INTO users") && sql.includes("password_hash, phone)")) {
      // The personal social insert: (id, provider, subject, created_at, email, email_verified_at, phone).
      if (params[4] && byEmail(params[4])) {throw Object.assign(new Error("duplicate key"), { code: "23505" });}
      users.push(userRow({ id: params[0], provider: params[1], provider_subject: params[2], created_at: params[3], email: params[4], email_verified_at: params[5], is_employer: false }));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO users")) {
      users.push(userRow({
        id: params[0],
        provider: params[1],
        provider_subject: params[2],
        display_name: params[3],
        locale: params[4],
        created_at: params[5],
        email: params[6],
        email_verified_at: params[7],
        is_employer: params[8],
        password_hash: params[9],
      }));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO user_consents")) {
      consents.push({
        user_id: params[0], reference_data: params[1], updated_at: params[2],
        terms_version: params[3] ?? null, age14_at: params[4] ?? null, service_terms_at: params[4] ?? null, privacy_at: params[4] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE users SET password_hash")) {
      const user = users.find((row) => row.id === params[0]);
      if (user) {user.password_hash = params[1];}
      return { rows: [], rowCount: user ? 1 : 0 };
    }
    if (sql.includes("FROM users") && sql.includes("lower(email)")) {
      const row = byEmail(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("FROM email_signups")) {
      const row = signups.find((item) => String(item.email).toLowerCase() === String(params[0]).toLowerCase());
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO exchange_codes")) {
      codes.push({
        code: params[0], user_id: params[1], code_challenge: params[2], expires_at: params[3],
        used_at: null, created_at: params[4], provider: params[5], provider_subject: params[6],
        email: params[7], email_verified: params[8], display_name: params[9], account_type: params[10],
        picture_url: params[11] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM exchange_codes")) {
      const row = codes.find((item) => item.code === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("provider_subject")) {
      const row = users.find((item) => item.provider === params[0] && item.provider_subject === params[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("INSERT INTO refresh_tokens")) {
      refresh.push({ id: params[0], user_id: params[1], token_hash: params[2], expires_at: params[3], revoked_at: null });
      access.push({ id: params[5], user_id: params[1], token_hash: params[6], expires_at: params[7] });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE refresh_tokens") && sql.includes("revoked_at")) {
      for (const row of refresh) {
        if (row.user_id === params[0] && (row.revoked_at === null || row.revoked_at === undefined)) {row.revoked_at = params[1];}
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE access_tokens")) {return { rows: [], rowCount: 1 };}
    if (sql.includes("FROM access_tokens")) {
      const token = access.find((row) => row.token_hash === params[0]);
      const user = token && users.find((row) => row.id === token.user_id);
      if (!token || !user) {return { rows: [], rowCount: 0 };}
      return { rows: [{ ...user, token_expires_at: token.expires_at }], rowCount: 1 };
    }
    if (sql.includes("FROM users WHERE id")) {
      const user = users.find((row) => row.id === params[0]);
      return { rows: user ? [user] : [], rowCount: user ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO oauth_states")) {
      states.push({
        state: params[0], provider: params[1], code_challenge: params[2], redirect_uri: params[3],
        final_uri: params[4], expires_at: params[5], created_at: params[6], account_type: params[7],
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("FROM oauth_states")) {
      const row = states.find((item) => item.state === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("DELETE FROM oauth_states")) {
      const index = states.findIndex((item) => item.state === params[0]);
      if (index >= 0) {states.splice(index, 1);}
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE exchange_codes")) {
      const row = codes.find((item) => item.code === params[0] && (item.used_at === null || item.used_at === undefined));
      if (!row) {return { rows: [], rowCount: 0 };}
      row.used_at = params[1];
      return { rows: [{ code: row.code }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return { query, sqls, users, signups, tokens, consents, refresh, states, codes, mailCodes, phoneCodes, companies, members };
};

const deps = (db: ReturnType<typeof createDb>, mailer?: { send(mail: Mail): Promise<void> }, fetchImpl?: typeof fetch): Deps => ({
  query: db.query,
  now: () => NOW,
  mailer,
  fetch: fetchImpl,
});

const codeFrom = (mail: Mail): string => {
  const code = mail.text.match(/\b\d{6}\b/)?.[0];
  assert.ok(code);
  return code;
};

const ticket = async (db: ReturnType<typeof createDb>, mail: Mail, query: Deps["query"] = db.query): Promise<string> => {
  const res = await handle(post("/api/v1/auth/email/signup/code", { email: mail.to, code: codeFrom(mail) }), env(), { query, now: () => NOW });
  assert.equal(res.status, 200, await res.clone().text());
  const token = at(await readJson(res), "data", "token");
  assert.equal(typeof token, "string");
  return String(token);
};

const ready = async (db: ReturnType<typeof createDb>, mail: Mail): Promise<string> => {
  const token = await ticket(db, mail);
  const signup = db.signups.find((row) => row.id === db.tokens.at(-1)?.signup_id);
  assert.ok(signup);
  Object.assign(signup, {
    b_no: "1234567890", company_name: "푸시", legal_name: null, representative_name: "김대표", business_verified_at: NOW.toISOString(),
    phone: "+821012345678", phone_verified_at: NOW.toISOString(),
  });
  return token;
};

const tokenFrom = (mail: Mail): string => {
  const url = mail.text.match(/https?:\/\/\S+/)?.[0] ?? "";
  const token = new URL(url).searchParams.get("token");
  assert.ok(token);
  return token;
};

const calls = (db: ReturnType<typeof createDb>, needle: string): Array<Call> =>
  db.sqls.filter((call) => call.sql.includes(needle));

const noQuery = async (): Promise<never> => {
  throw new Error("the mailer must not query here");
};

test("signup accepts an employer account and rejects a personal account", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const res = await handle(
    post("/api/v1/auth/email/signup", signupBody()),
    env({ APP_WEB_ORIGIN: "http://web.example" }),
    deps(db, mailer),
  );
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { data: { cooldownSeconds: 60, expiresAt: "2026-10-21T00:10:00Z" } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, EMAIL);
  assert.equal(sent[0].subject, "[Push] 이메일 인증 코드");
  const code = codeFrom(sent[0]);
  assert.equal(sent[0].text, `인증 코드: ${code}\n10분 안에 입력해 주세요.`);
  assert.doesNotMatch(sent[0].text + sent[0].html, /token=|https?:/);
  assert.equal(db.users.length, 0);
  assert.equal(db.signups.length, 1);
  const insert = db.sqls.find((call) => call.sql.startsWith("INSERT INTO email_signups"));
  assert.ok(insert);
  assert.doesNotMatch(insert.sql, /password/);
  assert.equal(db.signups[0].password_hash, null);
  assert.equal(db.tokens.length, 0);
  assert.equal(db.mailCodes.length, 1);
  assert.equal(db.mailCodes[0].id, db.signups[0].id);
  assert.equal(db.mailCodes[0].user_id, null);
  assert.equal(db.mailCodes[0].purpose, "SIGNUP");
  assert.equal(db.mailCodes[0].code_hash, await sha256Hex(`${String(db.signups[0].id)}:${code}`));
  assert.equal(db.mailCodes[0].expires_at, "2026-10-21T00:10:00.000Z");
  assert.equal(insert.params[2], true);
  assert.equal(insert.params[4], false);

  resetLimits();
  const personal = await handle(
    post("/api/v1/auth/email/signup", signupBody({ accountType: "PERSONAL" })),
    env(),
    deps(db, mailer),
  );
  assert.equal(personal.status, 400);
  assert.equal(at(await readJson(personal), "error", "details", "field"), "accountType");
  assert.equal(sent.length, 1);

  for (const agreeTerms of [undefined, false, "true"]) {
    resetLimits();
    const unagreed = await handle(post("/api/v1/auth/email/signup", signupBody({ agreeTerms })), env(), deps(db, mailer));
    assert.equal(unagreed.status, 400, String(agreeTerms));
    assert.equal(at(await readJson(unagreed), "error", "details", "field"), "agreeTerms");
  }
  assert.equal(sent.length, 1);

  resetLimits();
  const sneaky = await handle(
    post("/api/v1/auth/email/signup", signupBody({ email: "other@push.app", password: "attacker-chosen-1" })),
    env(),
    deps(db, mailer),
  );
  assert.equal(sneaky.status, 202);
  assert.equal(db.signups.at(-1)?.password_hash, null);
});

test("employer signup with a free-mail address is 422 FREE_MAIL_DOMAIN before any row or mail", async () => {
  for (const email of ["ada@gmail.com", "Ada@Naver.com", "ada@hanmail.net"]) {
    resetLimits();
    const sent: Array<Mail> = [];
    const db = createDb();
    const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
    const res = await handle(post("/api/v1/auth/email/signup", signupBody({ email })), env(), deps(db, mailer));
    assert.equal(res.status, 422, email);
    const body = await readJson(res);
    assert.equal(at(body, "error", "code"), "FREE_MAIL_DOMAIN");
    assert.equal(at(body, "error", "details", "field"), "email");
    assert.equal(db.sqls.some((call) => ["email_signups", "email_tokens", "contact_email_codes"].some((table) => call.sql.includes(table))), false);
    assert.equal(sent.length, 0);
  }
});

test("verify takes the password after the code and keeps the token when it is too short or long", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const token = await ready(db, sent[0]);

  for (const password of [undefined, "short", "x".repeat(129)]) {
    resetLimits();
    const bad = await handle(post("/api/v1/auth/email/verify", { token, password }), env(), deps(db, mailer));
    const body = await readJson(bad);
    assert.equal(bad.status, 400, String(password));
    assert.equal(at(body, "error", "details", "field"), "password");
    assert.equal(db.users.length, 0);
    assert.equal(db.tokens[0].used_at ?? null, null);
  }

  resetLimits();
  const ok = await handle(post("/api/v1/auth/email/verify", { token, password: "chosen-by-owner-1" }), env(), deps(db, mailer));
  assert.equal(ok.status, 200);
  assert.equal(await verifyPassword("chosen-by-owner-1", String(db.users[0].password_hash)), true);
});

test("only the newest code opens a signup, and it opens that signup, not an older one for the address", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const first = await handle(post("/api/v1/auth/email/signup", signupBody({ displayName: "Intruder" })), env(), deps(db, mailer));
  db.mailCodes[0].sent_at = new Date(NOW.getTime() - 61_000).toISOString();
  resetLimits();
  const second = await handle(post("/api/v1/auth/email/signup", signupBody({ displayName: "Owner" })), env(), deps(db, mailer));
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(db.signups.length, 2);
  assert.equal(sent.length, 2);
  assert.equal(db.mailCodes[0].consumed_at, NOW.toISOString());
  const stale = await handle(post("/api/v1/auth/email/signup/code", { email: EMAIL, code: codeFrom(sent[0]) }), env(), deps(db, mailer));
  assert.equal(stale.status, 400);
  assert.equal(at(await readJson(stale), "error", "code"), "EMAIL_CODE_INVALID");
  const token = await ready(db, sent[1]);
  assert.equal(db.tokens[0].signup_id, db.signups[1].id);
  resetLimits();
  const verified = await handle(post("/api/v1/auth/email/verify", { token, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(verified.status, 200);
  assert.equal(db.users[0].display_name, "Owner");
  assert.equal(db.signups.length, 0);
});

test("a signup row made before the password moved still verifies without one", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  db.signups[0].password_hash = await hashPassword(PASSWORD);

  const res = await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]) }), env(), deps(db, mailer));

  assert.equal(res.status, 200);
  assert.equal(await verifyPassword(PASSWORD, String(db.users[0].password_hash)), true);
});

test("signup reports the existing account type", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  db.users.push(userRow({ is_employer: false }));
  const personal = await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const personalBody = await readJson(personal);
  assert.equal(personal.status, 409);
  assert.equal(at(personalBody, "error", "code"), "EMAIL_TAKEN");
  assert.equal(at(personalBody, "error", "details", "accountType"), "PERSONAL");
  assert.equal(at(personalBody, "error", "message"), "이 이메일로 가입한 개인 계정이 있어요");

  resetLimits();
  db.users[0].is_employer = true;
  const employer = await handle(
    post("/api/v1/auth/email/signup", signupBody({ accountType: "EMPLOYER" })),
    env(),
    deps(db, mailer),
  );
  const employerBody = await readJson(employer);
  assert.equal(employer.status, 409);
  assert.equal(at(employerBody, "error", "code"), "EMAIL_TAKEN");
  assert.equal(at(employerBody, "error", "details", "accountType"), "EMPLOYER");
  assert.equal(at(employerBody, "error", "message"), "이 이메일로 가입한 기업 계정이 있어요");
  assert.equal(sent.length, 0);
  assert.equal(calls(db, "INSERT INTO users").length, 0);
});

test("verify creates the email user and a second use is rejected", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(
    post("/api/v1/auth/email/signup", signupBody({ accountType: "EMPLOYER" })),
    env(),
    deps(db, mailer),
  );
  resetLimits();
  const token = await ready(db, sent[0]);
  const res = await handle(post("/api/v1/auth/email/verify", { token, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(res.status, 200);
  const body = await readJson(res);
  assert.equal(at(body, "data", "expiresIn"), 900);
  assert.ok(at(body, "data", "accessToken"));
  assert.ok(at(body, "data", "refreshToken"));
  assert.equal(at(body, "data", "user", "accountType"), "EMPLOYER");
  assert.equal(at(body, "data", "user", "companyId"), db.companies[0].id);
  assert.equal(at(body, "data", "user", "companyRole"), "ADMIN");
  assert.equal(db.users.length, 1);
  const created = db.sqls.filter((call) => call.sql.startsWith("WITH u AS ("));
  assert.equal(created.length, 1);
  assert.match(created[0].sql, /INSERT INTO users[\s\S]*INSERT INTO companies[\s\S]*INSERT INTO company_members[\s\S]*'ADMIN'/);
  assert.equal(calls(db, "INSERT INTO users").length, 1);
  assert.equal(db.users[0].is_employer, true);
  assert.equal(db.users[0].email, EMAIL);
  assert.equal(db.users[0].email_verified_at, NOW.toISOString());
  assert.equal(db.users[0].phone, "+821012345678");
  assert.equal(await verifyPassword(PASSWORD, String(db.users[0].password_hash)), true);
  assert.deepEqual(db.companies, [{ id: db.companies[0].id, b_no: "1234567890", name: "푸시", verified_at: NOW.toISOString(), legal_name: null, representative_name: "김대표" }]);
  assert.deepEqual(db.members, [{ company_id: db.companies[0].id, user_id: db.users[0].id, role: "ADMIN", created_at: NOW.toISOString() }]);
  assert.equal(db.signups.length, 0);
  assert.deepEqual(db.consents, [{
    user_id: db.users[0].id, reference_data: false, updated_at: NOW.toISOString(),
    terms_version: TERMS_VERSION, age14_at: NOW.toISOString(), service_terms_at: NOW.toISOString(), privacy_at: NOW.toISOString(),
  }]);
  assert.equal(db.tokens[0].used_at, NOW.toISOString());
  assert.equal(at(body, "data", "user", "id"), db.users[0].id);

  resetLimits();
  const again = await handle(post("/api/v1/auth/email/verify", { token, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(again.status, 401);
  assert.equal(db.users.length, 1);
});

test("verify with an expired unused token is 410 TOKEN_EXPIRED with the signup email", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody({ email: "Mina@Push.app" })), env(), deps(db, mailer));
  const token = await ready(db, sent[0]);
  db.tokens[0].expires_at = new Date(NOW.getTime() - 1000).toISOString();
  resetLimits();
  const res = await handle(post("/api/v1/auth/email/verify", { token, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(res.status, 410);
  const body = await readJson(res);
  assert.equal(at(body, "error", "code"), "TOKEN_EXPIRED");
  assert.deepEqual(at(body, "error", "details"), { email: "mina@push.app" });
  assert.equal(db.tokens[0].used_at, null);
  assert.equal(db.users.length, 0);
  const unknown = await handle(post("/api/v1/auth/email/verify", { token: "nope", password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(unknown.status, 401);
});

test("login waits for verification and checks the password", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  resetLimits();
  const early = await handle(post("/api/v1/auth/email/login", { email: EMAIL, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(early.status, 401);
  assert.equal(at(await readJson(early), "error", "code"), "INVALID_CREDENTIALS");

  resetLimits();
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  const wrong = await handle(post("/api/v1/auth/email/login", { email: EMAIL, password: "nope1234" }), env(), deps(db, mailer));
  assert.equal(wrong.status, 401);
  assert.equal(at(await readJson(wrong), "error", "code"), "INVALID_CREDENTIALS");
  resetLimits();
  const ok = await handle(post("/api/v1/auth/email/login", { email: EMAIL, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(ok.status, 200);
  const body = await readJson(ok);
  assert.equal(at(body, "data", "user", "accountType"), "EMPLOYER");
  assert.ok(at(body, "data", "accessToken"));
});

test("password reset does not reveal unknown emails", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const unknown = await handle(post("/api/v1/auth/email/password-reset", { email: "missing@push.app" }), env(), deps(db, mailer));
  assert.equal(unknown.status, 202);
  assert.deepEqual(await unknown.json(), { data: { accepted: true } });
  assert.equal(sent.length, 0);

  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  resetLimits();
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  const known = await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env({ APP_WEB_ORIGIN: "https://company.push.devcyjoon.tech/" }), deps(db, mailer));
  assert.equal(known.status, 202);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /https:\/\/company\.push\.devcyjoon\.tech\/auth\/reset\?token=/);
  const reset = db.sqls.find((call) => call.sql.includes("INSERT INTO email_tokens") && call.params[3] === "RESET");
  assert.ok(reset);
  assert.equal(reset.params[1], db.users[0].id);
  assert.equal(reset.params[2], null);
  assert.equal(reset.params[5], "2026-10-21T01:00:00.000Z");
});

test("an English request gets the signup code and the reset mail in English", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const headers = { "accept-language": "en" };
  const signup = await handle(post("/api/v1/auth/email/signup", signupBody(), headers), env(), deps(db, mailer));
  assert.equal(signup.status, 202);
  const code = codeFrom(sent[0]);
  assert.equal(sent[0].subject, "[Push] Your email code");
  assert.equal(sent[0].text, `Your code: ${code}\nEnter it within 10 minutes.`);
  assert.equal(sent[0].html, `<p>Your code: <strong>${code}</strong></p><p>Enter it within 10 minutes.</p>`);
  resetLimits();
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  const reset = await handle(
    post("/api/v1/auth/email/password-reset", { email: EMAIL }, headers),
    env({ APP_WEB_ORIGIN: "https://company.push.devcyjoon.tech" }),
    deps(db, mailer),
  );
  assert.equal(reset.status, 202);
  assert.equal(sent[1].subject, "[Push] Reset your password");
  assert.match(sent[1].text, /^Open the link below to reset your password\./);
  assert.match(sent[1].text, /If you didn't ask for this, you can ignore this email\./);
});

test("password reset confirm changes the password and revokes refresh tokens", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  resetLimits();
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env(), deps(db, mailer));
  const previous = db.users[0].password_hash;
  const userId = db.users[0].id;
  const before = db.sqls.length;
  resetLimits();
  const res = await handle(
    post("/api/v1/auth/email/password-reset/confirm", { token: tokenFrom(sent[1]), password: "newpass123" }),
    env(),
    deps(db, mailer),
  );
  assert.equal(res.status, 204);
  assert.notEqual(db.users[0].password_hash, previous);
  const revoke = db.sqls.slice(before).find((call) => call.sql.includes("UPDATE refresh_tokens SET revoked_at = $2, revoked_reason = $3 WHERE user_id = $1"));
  assert.ok(revoke);
  assert.equal(revoke.params[0], userId);
  assert.equal(revoke.params[2], "password_reset");
  assert.ok(db.refresh.some((row) => row.user_id === userId));
  assert.ok(db.refresh.filter((row) => row.user_id === userId).every((row) => (row.revoked_at !== null && row.revoked_at !== undefined)));
  resetLimits();
  const oldLogin = await handle(post("/api/v1/auth/email/login", { email: EMAIL, password: PASSWORD }), env(), deps(db, mailer));
  assert.equal(oldLogin.status, 401);
  resetLimits();
  const next = await handle(post("/api/v1/auth/email/login", { email: EMAIL, password: "newpass123" }), env(), deps(db, mailer));
  assert.equal(next.status, 200);
});

test("github employer start is rejected and google stores the account type", async () => {
  resetLimits();
  const db = createDb();
  const denied = await handle(new Request(
    "https://core.example/api/v1/auth/github/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=push://auth/callback&accountType=EMPLOYER",
  ), env(), deps(db));
  const deniedBody = await readJson(denied);
  assert.equal(denied.status, 400);
  assert.equal(at(deniedBody, "error", "code"), "VALIDATION_ERROR");
  assert.equal(at(deniedBody, "error", "details", "field"), "accountType");
  assert.equal(db.sqls.some((call) => call.sql.includes("oauth_states")), false);

  resetLimits();
  const ok = await handle(new Request(
    "https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=push://auth/callback&accountType=EMPLOYER",
  ), env(), deps(db));
  assert.equal(ok.status, 200);
  const insert = db.sqls.find((call) => call.sql.startsWith("INSERT INTO oauth_states"));
  assert.ok(insert);
  assert.match(insert.sql, /account_type/);
  assert.equal(insert.params[7], "EMPLOYER");

  resetLimits();
  const local = await handle(new Request(
    "https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=" + encodeURIComponent("http://127.0.0.1:5174/auth/callback"),
  ), env({ APP_ENV: "development" }), deps(db));
  assert.equal(local.status, 200);
  const personal = db.sqls.filter((call) => call.sql.startsWith("INSERT INTO oauth_states")).at(-1);
  assert.equal(personal?.params[7], "PERSONAL");

  resetLimits();
  const extra = await handle(new Request(
    "https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=" + encodeURIComponent("https://web.example/auth/callback"),
  ), env({ OAUTH_REDIRECT_ORIGINS: "https://web.example" }), deps(db));
  assert.equal(extra.status, 200);
  resetLimits();
  const evil = await handle(new Request(
    "https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=" + encodeURIComponent("https://evil.example/auth/callback"),
  ), env({ OAUTH_REDIRECT_ORIGINS: "https://web.example" }), deps(db));
  assert.equal(evil.status, 400);
  assert.equal(at(await readJson(evil), "error", "details", "field"), "redirectUri");
});

const start = (redirect: string, appEnv: string) => handle(new Request(
  "https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=" + encodeURIComponent(redirect),
), env({ APP_ENV: appEnv }), deps(createDb()));

test("production refuses a localhost redirectUri", async () => {
  for (const redirect of ["http://localhost:5173/auth/callback", "http://127.0.0.1:4000/auth/callback"]) {
    resetLimits();
    const prod = await start(redirect, "production");
    assert.equal(prod.status, 400, redirect);
    assert.equal(at(await readJson(prod), "error", "details", "field"), "redirectUri");
    resetLimits();
    assert.equal((await start(redirect, "development")).status, 200, redirect);
  }
  resetLimits();
  assert.equal((await start("push://auth/callback", "production")).status, 200);
});

const googleFetch = (verified: boolean) => async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("token")) {return Response.json({ access_token: "ya29" });}
  return Response.json({ sub: "gsub", email: "ada@push.app", email_verified: verified, name: "Ada", picture: "https://lh3.googleusercontent.com/a/abc=s96-c" });
};

const exchangeCode = async (db: ReturnType<typeof createDb>, verified: boolean, verifier: string): Promise<string> => {
  const callback = await handle(
    new Request("https://core.example/api/v1/auth/google/callback?code=abc&state=s1"),
    env(),
    deps(db, undefined, googleFetch(verified)),
  );
  assert.equal(callback.status, 302);
  assert.equal(calls(db, "INSERT INTO users").length, 0);
  const location = callback.headers.get("location") ?? "";
  const code = new URL(location).searchParams.get("code");
  assert.ok(code);
  const inserted = db.sqls.find((call) => call.sql.startsWith("INSERT INTO exchange_codes"));
  assert.ok(inserted);
  assert.equal(inserted.params[1], null);
  assert.equal(inserted.params[2], await pkceChallenge(verifier));
  assert.equal(inserted.params[5], "google");
  assert.equal(inserted.params[6], "gsub");
  assert.equal(inserted.params[7], "ada@push.app");
  assert.equal(inserted.params[8], verified);
  assert.equal(inserted.params[10], "PERSONAL");
  assert.equal(inserted.params[11], "https://lh3.googleusercontent.com/a/abc=s96-c");
  return code;
};

test("exchange rejects unverified google email and creates a new personal account without a phone", async () => {
  const verifier = "verifier-verifier-verifier-verifier-verifier";
  const challenge = await pkceChallenge(verifier);
  resetLimits();
  const unverified = createDb();
  unverified.states.push({
    state: "s1", provider: "google", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/google/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const badCode = await exchangeCode(unverified, false, verifier);
  resetLimits();
  const bad = await handle(post("/api/v1/auth/exchange", { code: badCode, codeVerifier: verifier }), env(), deps(unverified));
  assert.equal(bad.status, 400);
  assert.equal(at(await readJson(bad), "error", "code"), "EMAIL_NOT_VERIFIED");
  assert.equal(unverified.users.length, 0);

  resetLimits();
  const taken = createDb();
  taken.users.push(userRow({ email: "ada@push.app", is_employer: true }));
  taken.states.push({
    state: "s1", provider: "google", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/google/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const takenCode = await exchangeCode(taken, true, verifier);
  resetLimits();
  const conflict = await handle(post("/api/v1/auth/exchange", { code: takenCode, codeVerifier: verifier }), env(), deps(taken));
  const conflictBody = await readJson(conflict);
  assert.equal(conflict.status, 200);
  assert.equal(at(conflictBody, "data", "pendingToken"), undefined);
  assert.equal(at(conflictBody, "data", "created"), true);
  // The employer keeps the email; the new personal account starts without one.
  assert.equal(taken.users.length, 2);
  assert.equal(taken.users[1].email, null);

  resetLimits();
  const linked = createDb();
  linked.users.push(userRow({ email: "ada@push.app", is_employer: false }));
  linked.states.push({
    state: "s1", provider: "google", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/google/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const linkedCode = await exchangeCode(linked, true, verifier);
  resetLimits();
  const session = await handle(post("/api/v1/auth/exchange", { code: linkedCode, codeVerifier: verifier }), env(), deps(linked));
  assert.equal(session.status, 200);
  const body = await readJson(session);
  assert.equal(at(body, "data", "pendingToken"), undefined);
  assert.equal(linked.users.length, 2);
  assert.notEqual(at(body, "data", "user", "id"), linked.users[0].id);

  resetLimits();
  const created = createDb();
  created.states.push({
    state: "s1", provider: "google", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/google/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const createdCode = await exchangeCode(created, true, verifier);
  resetLimits();
  const made = await handle(post("/api/v1/auth/exchange", { code: createdCode, codeVerifier: verifier }), env(), deps(created));
  assert.equal(made.status, 200);
  const madeBody = await readJson(made);
  assert.equal(at(madeBody, "data", "pendingToken"), undefined);
  assert.equal(typeof at(madeBody, "data", "accessToken"), "string");
  assert.equal(created.users.length, 1);
  assert.equal(created.users[0].email, "ada@push.app");
  assert.equal(created.users[0].phone ?? null, null);
});

const objectEmails = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("access_token")) {return Response.json({ access_token: "gho_x" });}
  const ua = new Headers(init?.headers).get("user-agent");
  return ua ? Response.json({ id: 42, login: "ada" }) : new Response("forbidden", { status: 403 });
};

test("github callback keeps a missing email on the exchange code", async () => {
  const verifier = "verifier-verifier-verifier-verifier-verifier";
  const challenge = await pkceChallenge(verifier);
  resetLimits();
  const db = createDb();
  db.states.push({
    state: "s1", provider: "github", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/github/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const seen: Array<{ url: string; ua: string | null; auth: string | null }> = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    seen.push({ url, ua: headers.get("user-agent"), auth: headers.get("authorization") });
    if (url.includes("access_token")) {return Response.json({ access_token: "gho_x" });}
    if (url.includes("/user/emails")) {
      return Response.json([
        { email: "other@push.app", primary: false, verified: true },
        { email: "Ada@push.app", primary: true, verified: true },
        { email: "nope@push.app", primary: true, verified: false },
      ]);
    }
    return Response.json({ id: 42, login: "ada" });
  };
  const callback = await handle(
    new Request("https://core.example/api/v1/auth/github/callback?code=abc&state=s1"),
    env(),
    deps(db, undefined, fetchImpl),
  );
  assert.equal(callback.status, 302);
  const emails = seen.find((call) => call.url.includes("/user/emails"));
  assert.ok(emails);
  assert.equal(emails.ua, "push-be");
  assert.equal(emails.auth, "Bearer gho_x");
  const userCall = seen.find((call) => call.url.endsWith("/user"));
  assert.equal(userCall?.ua, "push-be");
  const inserted = db.sqls.find((call) => call.sql.startsWith("INSERT INTO exchange_codes"));
  assert.ok(inserted);
  assert.equal(inserted.params[1], null);
  assert.equal(inserted.params[5], "github");
  assert.equal(inserted.params[6], "42");
  assert.equal(inserted.params[7], "ada@push.app");
  assert.equal(inserted.params[8], true);
  const code = new URL(callback.headers.get("location") ?? "").searchParams.get("code");
  resetLimits();
  const session = await handle(post("/api/v1/auth/exchange", { code, codeVerifier: verifier }), env(), deps(db));
  assert.equal(session.status, 200);
  const made = await readJson(session);
  assert.equal(typeof at(made, "data", "accessToken"), "string");
  assert.equal(db.users.length, 1);
  assert.equal(db.users[0].email, "ada@push.app");

  resetLimits();
  const bare = createDb();
  bare.states.push({
    state: "s1", provider: "github", code_challenge: challenge,
    redirect_uri: "https://core.example/api/v1/auth/github/callback",
    final_uri: "push://auth/callback", expires_at: "2099-01-01T00:00:00Z", account_type: "PERSONAL",
  });
  const again = await handle(
    new Request("https://core.example/api/v1/auth/github/callback?code=abc&state=s1"),
    env(),
    deps(bare, undefined, objectEmails),
  );
  assert.equal(again.status, 302);
  const profile = bare.sqls.find((call) => call.sql.startsWith("INSERT INTO exchange_codes"));
  assert.equal(profile?.params[8], false);
  const bareCode = new URL(again.headers.get("location") ?? "").searchParams.get("code");
  resetLimits();
  const rejected = await handle(post("/api/v1/auth/exchange", { code: bareCode, codeVerifier: verifier }), env(), deps(bare));
  assert.equal(rejected.status, 400);
  assert.equal(at(await readJson(rejected), "error", "code"), "EMAIL_NOT_VERIFIED");
  assert.equal(bare.users.length, 0);
});

test("a missing mail binding still accepts signup", async () => {
  resetLimits();
  const logs: Array<string> = [];
  const log = mock.method(console, "info", (...args: Array<unknown>) => { logs.push(args.map(String).join(" ")); });
  try {
    const db = createDb();
    const res = await handle(post("/api/v1/auth/email/signup", signupBody()), env({ APP_ENV: "development" }), deps(db));
    assert.equal(res.status, 202);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /noreply@push.local/);
    assert.match(logs[0], /\[Push\] 이메일 인증 코드 인증 코드: \d{6}/);
  } finally {
    log.mock.restore();
  }
});

test("the EMAIL binding sends mail from MAIL_FROM", async () => {
  resetLimits();
  const sent: Array<{ to: string; from: string; subject: string; text: string; html: string }> = [];
  const db = createDb();
  const res = await handle(
    post("/api/v1/auth/email/signup", signupBody()),
    env({
      MAIL_FROM: "noreply@push.app",
      EMAIL: { send: async (message) => { sent.push(message); } },
    }),
    deps(db),
  );
  assert.equal(res.status, 202);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].from, "noreply@push.app");
  assert.equal(sent[0].to, EMAIL);
  assert.match(sent[0].html, /<strong>\d{6}<\/strong>/);
});

const KEY = "re_test_secret";
const FROM = "Push <no-reply@push.app>";

const asRequest = (input: RequestInfo | URL, init?: RequestInit): Request =>
  input instanceof Request ? input : new Request(input, init);

const blockLiveFetch = (): (() => void) => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("live fetch");
  });
  return () => {
    globalThis.fetch = original;
  };
};

test("RESEND_API_KEY posts the signup mail through the injected fetch", async () => {
  resetLimits();
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const restore = blockLiveFetch();
  try {
    const db = createDb();
    const res = await handle(
      post("/api/v1/auth/email/signup", signupBody()),
      env({ RESEND_API_KEY: KEY, MAIL_FROM: FROM }),
      deps(db, undefined, fetchImpl),
    );
    assert.equal(res.status, 202);
    assert.equal(calls.length, 1);
    const request = asRequest(calls[0].input, calls[0].init);
    const body = await readJson(request);
    const text = String(at(body, "text"));
    assert.equal(request.url, "https://api.resend.com/emails");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(typeof at(body, "to"), "string");
    assert.equal(at(body, "from"), FROM);
    assert.equal(at(body, "to"), EMAIL);
    assert.equal(at(body, "subject"), "[Push] 이메일 인증 코드");
    const code = text.match(/\d{6}/)?.[0] ?? "";
    assert.equal(text, `인증 코드: ${code}\n10분 안에 입력해 주세요.`);
    assert.equal(at(body, "html"), `<p>인증 코드: <strong>${code}</strong></p><p>10분 안에 입력해 주세요.</p>`);
    assert.equal(request.headers.get("idempotency-key"), db.signups[0].id);
    assert.equal(request.headers.get("idempotency-key")?.includes(code), false);
  } finally {
    restore();
  }
});

test("a Resend error status throws and the log has the status without the key", async () => {
  const logs: Array<string> = [];
  const log = mock.method(console, "info", (...args: Array<unknown>) => { logs.push(args.map(String).join(" ")); });
  const fetchImpl = (async () => new Response(KEY, { status: 422 })) as typeof fetch;
  try {
    const mailer = createMailer({ RESEND_API_KEY: KEY, MAIL_FROM: FROM }, { query: noQuery, fetch: fetchImpl });
    await assert.rejects(() => mailer.send({
      to: EMAIL,
      subject: "이메일 인증",
      text: "http://localhost:5174/auth/verify?token=abc",
      html: "<p>x</p>",
      idempotencyKey: "abc",
    }));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /422/);
    assert.equal(logs[0].includes(KEY), false);
    assert.equal(logs[0].includes("Bearer"), false);
    assert.equal(logs[0].includes("Authorization"), false);
  } finally {
    log.mock.restore();
  }
});

test("an unconfigured mailer logs the recipient and the link only in development", async () => {
  const sent = { to: EMAIL, subject: "이메일 인증", text: "http://localhost:5174/auth/verify?token=live", html: "<p>x</p>" };
  const logged = async (appEnv: string) => {
    const logs: Array<string> = [];
    const log = mock.method(console, "info", (...args: Array<unknown>) => { logs.push(args.map(String).join(" ")); });
    try {
      await createMailer({ APP_ENV: appEnv }, { query: noQuery }).send(sent);
    } finally {
      log.mock.restore();
    }
    return logs.join("\n");
  };
  const production = await logged("production");
  assert.equal(production.includes(EMAIL), false);
  assert.equal(production.includes("token=live"), false);
  const development = await logged("development");
  assert.ok(development.includes(EMAIL));
  assert.ok(development.includes("token=live"));
});

test("RESEND_API_KEY skips the EMAIL binding", async () => {
  resetLimits();
  const sent: Array<{ to: string }> = [];
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const restore = blockLiveFetch();
  try {
    const db = createDb();
    const res = await handle(
      post("/api/v1/auth/email/signup", signupBody()),
      env({
        RESEND_API_KEY: KEY,
        MAIL_FROM: FROM,
        EMAIL: { send: async (message) => { sent.push(message); } },
      }),
      deps(db, undefined, fetchImpl),
    );
    assert.equal(res.status, 202);
    assert.equal(sent.length, 0);
    assert.equal(calls.length, 1);
    const request = asRequest(calls[0].input, calls[0].init);
    assert.equal(request.url, "https://api.resend.com/emails");
  } finally {
    restore();
  }
});

test("a whitespace RESEND_API_KEY keeps the local mail log", async () => {
  resetLimits();
  const calls: Array<unknown> = [];
  const logs: Array<string> = [];
  const log = mock.method(console, "info", (...args: Array<unknown>) => { logs.push(args.map(String).join(" ")); });
  const fetchImpl = (async () => {
    calls.push(1);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const restore = blockLiveFetch();
  try {
    const db = createDb();
    const res = await handle(
      post("/api/v1/auth/email/signup", signupBody()),
      env({ RESEND_API_KEY: " \t\n " }),
      deps(db, undefined, fetchImpl),
    );
    assert.equal(res.status, 202);
    assert.equal(calls.length, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /noreply@push.local/);
  } finally {
    log.mock.restore();
    restore();
  }
});

test("mail without an idempotency key sends a uuid key", async () => {
  let header = "";
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    header = asRequest(input, init).headers.get("idempotency-key") ?? "";
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const mailer = createMailer({ RESEND_API_KEY: KEY, MAIL_FROM: FROM }, { query: noQuery, fetch: fetchImpl });
  await mailer.send({ to: EMAIL, subject: "s", text: "t", html: "h" });
  assert.match(header, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test("a refused mail logs only Resend's error name", async () => {
  const log = mock.method(console, "info", () => {});
  const fetchImpl = (async () => new Response(JSON.stringify({ name: "validation_error", message: `bad to ${EMAIL}` }), { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(createMailer({ RESEND_API_KEY: KEY, MAIL_FROM: FROM }, { query: noQuery, fetch: fetchImpl }).send({ to: EMAIL, subject: "s", text: "t", html: "h" }));
    const lines = log.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(lines.includes("[mail] resend status 400 validation_error"));
    assert.ok(lines.every((line) => !line.includes(EMAIL)));
  } finally {
    log.mock.restore();
  }
});

const counted = (db: ReturnType<typeof createDb>): Deps["query"] => {
  const hits = new Map<string, number>();
  return async (sql, params = []) => {
    if (!sql.includes("rate_limits")) {return db.query(sql, params);}
    const bucket = String(params[0]);
    const used = hits.get(bucket) ?? 0;
    if (used >= Number(params[2])) {return { rows: [], rowCount: 0 };}
    hits.set(bucket, used + 1);
    return { rows: [{ hits: used + 1 }], rowCount: 1 };
  };
};

const loginFrom = (query: Deps["query"], ip: string, email: string, password: string, now = NOW) => handle(
  post("/api/v1/auth/email/login", { email, password }, { "cf-connecting-ip": ip }),
  env(),
  { query, now: () => now },
);

test("login failures are limited per address and email, so another address is not locked out", async () => {
  resetLimits();
  const query = counted(createDb());
  const statuses: Array<number> = [];
  for (let i = 0; i < 11; i++) {statuses.push((await loginFrom(query, "10.0.0.1", "Victim@push.app", "wrong-password-" + i)).status);}
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.equal(statuses[10], 429);
  assert.equal((await loginFrom(query, "10.0.0.2", "victim@push.app", "wrong-password-x")).status, 401);
});

test("one address is limited across emails", async () => {
  resetLimits();
  const query = counted(createDb());
  const statuses: Array<number> = [];
  for (let i = 0; i < 21; i++) {statuses.push((await loginFrom(query, "10.0.0.9", `user${i}@push.app`, "wrong-password")).status);}
  assert.deepEqual(statuses.slice(0, 20), Array(20).fill(401));
  assert.equal(statuses[20], 429);
});

test("an unverified account answers EMAIL_NOT_VERIFIED only after the right password", async () => {
  resetLimits();
  const db = createDb();
  db.users.push(userRow({ email_verified_at: null, password_hash: await hashPassword(PASSWORD) }));
  const query = counted(db);
  const wrong = await loginFrom(query, "10.0.0.1", EMAIL, "wrong-password-1");
  assert.equal(wrong.status, 401);
  assert.equal(at(await readJson(wrong), "error", "code"), "INVALID_CREDENTIALS");
  const right = await loginFrom(query, "10.0.0.1", EMAIL, PASSWORD);
  assert.equal(right.status, 403);
  assert.equal(at(await readJson(right), "error", "code"), "EMAIL_NOT_VERIFIED");
});

test("a pending signup looks like an unknown email to login", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const query = counted(db);
  const pending = await readJson(await loginFrom(query, "10.0.0.1", EMAIL, PASSWORD));
  const unknown = await readJson(await loginFrom(query, "10.0.0.1", "nobody@push.app", PASSWORD));
  assert.equal(at(pending, "error", "code"), "INVALID_CREDENTIALS");
  assert.equal(at(pending, "error", "message"), at(unknown, "error", "message"));
});

test("a password is guessed at most 30 times an hour", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  let now = NOW.getTime();
  const query = counted(db);
  const attempt = (password: string) => loginFrom(query, "10.0.0.1", EMAIL, password, new Date(now));
  for (let i = 0; i < 30; i++) {
    if (i > 0 && i % 10 === 0) {now += 60 * 1000;}
    assert.equal((await attempt("wrong-password-" + i)).status, 401, "guess " + i);
  }
  now += 60 * 1000;
  const locked = await attempt(PASSWORD);
  assert.equal(locked.status, 429);
  assert.equal(at(await readJson(locked), "error", "details", "retryAfterSec"), 3600);
  now += 61 * 60 * 1000;
  assert.equal((await attempt(PASSWORD)).status, 200);
});

test("signup and reset mails are limited per email", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const query = counted(db);
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  const statuses: Array<number> = [];
  for (let i = 0; i < 4; i++) {
    db.mailCodes.forEach((row) => { row.sent_at = new Date(NOW.getTime() - 61_000).toISOString(); });
    const res = await handle(post("/api/v1/auth/email/signup", signupBody(), { "cf-connecting-ip": `10.0.1.${i}` }), env(), { query, now: () => NOW, mailer });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [202, 202, 202, 429]);
  assert.equal(sent.length, 3);
  const reset = await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env(), { query, now: () => NOW, mailer });
  assert.equal(reset.status, 429);
});

test("signup is limited per IP across emails", async () => {
  resetLimits();
  const db = createDb();
  const query = counted(db);
  const mailer = { send: async () => {} };
  const statuses: Array<number> = [];
  for (let i = 0; i < 11; i++) {
    const res = await handle(post("/api/v1/auth/email/signup", signupBody({ email: `a${i}@push.app` }), { "cf-connecting-ip": "10.0.2.1" }), env(), { query, now: () => NOW, mailer });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(202), 429]);
  assert.equal(db.signups.length, 10);
});

test("a new reset link revokes the previous unused one", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env(), deps(db, mailer));
  await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env(), deps(db, mailer));
  const stale = await handle(post("/api/v1/auth/email/password-reset/confirm", { token: tokenFrom(sent[1]), password: "newpass123" }), env(), deps(db, mailer));
  assert.equal(stale.status, 401);
  const fresh = await handle(post("/api/v1/auth/email/password-reset/confirm", { token: tokenFrom(sent[2]), password: "newpass123" }), env(), deps(db, mailer));
  assert.equal(fresh.status, 204);
});

test("an unknown email still pays the password hash cost", async (t) => {
  resetLimits();
  const db = createDb();
  db.users.push(userRow({ password_hash: "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }));
  const logIn = (email: string) => handle(post("/api/v1/auth/email/login", { email, password: "wrong1234" }), env(), deps(db));
  // The first unknown address also makes the decoy hash.
  await logIn("warm@push.app");
  const derive = t.mock.method(crypto.subtle, "deriveBits");
  const paid = async (email: string): Promise<Array<unknown>> => {
    const before = derive.mock.callCount();
    await logIn(email);
    return derive.mock.calls.slice(before).map((call) => {
      const algorithm = call.arguments[0];
      return typeof algorithm === "object" && "iterations" in algorithm ? Number(algorithm.iterations) : 0;
    });
  };
  const known = await paid(EMAIL);
  assert.equal(known.length, 1);
  assert.deepEqual(await paid("nobody@push.app"), known);
});

const resetSetup = async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  resetLimits();
  await handle(post("/api/v1/auth/email/verify", { token: await ready(db, sent[0]), password: PASSWORD }), env(), deps(db, mailer));
  resetLimits();
  await handle(post("/api/v1/auth/email/password-reset", { email: EMAIL }), env(), deps(db, mailer));
  const token = tokenFrom(sent[1]);
  const peek = (value: string) => handle(new Request(`https://core.example/api/v1/auth/email/password-reset/${value}`), env(), deps(db, mailer));
  const confirm = (value: string) => handle(
    post("/api/v1/auth/email/password-reset/confirm", { token: value, password: "newpass123" }), env(), deps(db, mailer));
  return { db, token, peek, confirm, reset: db.tokens.find((row) => row.kind === "RESET")! };
};

test("reset confirm with an expired unused token is 410 TOKEN_EXPIRED with the account email", async () => {
  const { db, token, confirm, reset } = await resetSetup();
  reset.expires_at = new Date(NOW.getTime() - 1000).toISOString();
  const previous = db.users[0].password_hash;
  const res = await confirm(token);
  assert.equal(res.status, 410);
  const body = await readJson(res);
  assert.equal(at(body, "error", "code"), "TOKEN_EXPIRED");
  assert.deepEqual(at(body, "error", "details"), { email: EMAIL });
  assert.equal(reset.used_at, null);
  assert.equal(db.users[0].password_hash, previous);
  assert.equal((await confirm("nope")).status, 401);
});

test("GET password-reset lookup returns the email and never consumes the token", async () => {
  const { db, token, peek, confirm, reset } = await resetSetup();
  const before = db.sqls.length;
  const res = await peek(token);
  assert.equal(res.status, 200);
  assert.deepEqual(at(await readJson(res), "data"), { email: EMAIL });
  assert.equal(reset.used_at, null);
  assert.equal(db.sqls.slice(before).some((call) => /^(UPDATE|DELETE|INSERT)/.test(call.sql) && !call.sql.includes("rate_limits")), false);
  assert.equal((await confirm(token)).status, 204);
});

test("GET password-reset lookup: expired is 410 with the email, unknown and used are 401", async () => {
  const { token, peek, confirm, reset } = await resetSetup();
  assert.equal((await peek("nope")).status, 401);
  reset.expires_at = new Date(NOW.getTime() - 1000).toISOString();
  const expired = await peek(token);
  assert.equal(expired.status, 410);
  const body = await readJson(expired);
  assert.equal(at(body, "error", "code"), "TOKEN_EXPIRED");
  assert.deepEqual(at(body, "error", "details"), { email: EMAIL });
  reset.expires_at = new Date(NOW.getTime() + 60_000).toISOString();
  assert.equal((await confirm(token)).status, 204);
  assert.equal((await peek(token)).status, 401);
});

test("oauth callback consumes the state in one statement", async () => {
  resetLimits();
  const db = createDb();
  await handle(new Request("https://core.example/api/v1/auth/google/start?codeChallengeMethod=S256&codeChallenge=abc&redirectUri=push://auth/callback"), env(), deps(db));
  const state = String(db.states[0]?.state);
  const fetchImpl = (async (input: RequestInfo | URL) => String(input).includes("token")
    ? Response.json({ access_token: "at" })
    : Response.json({ sub: "g1", email: EMAIL, email_verified: true })) as typeof fetch;
  const res = await handle(new Request(`https://core.example/api/v1/auth/google/callback?code=c&state=${state}`), env(), deps(db, undefined, fetchImpl));
  assert.equal(res.status, 302);
  const stateCalls = calls(db, "oauth_states").filter((call) => !call.sql.startsWith("INSERT"));
  assert.equal(stateCalls.length, 1);
  assert.match(stateCalls[0]?.sql ?? "", /^DELETE FROM oauth_states WHERE state = \$1 RETURNING /);
});

test("without a mail provider only development prints the link", async () => {
  const logs: Array<string> = [];
  const log = mock.method(console, "info", (...args: Array<unknown>) => { logs.push(args.join(" ")); });
  try {
    const mail = { to: EMAIL, subject: "s", text: "https://web/auth/reset?token=secret-token", html: "" };
    await createMailer({ APP_ENV: "production" }, { query: noQuery }).send(mail);
    await createMailer({ APP_ENV: "development" }, { query: noQuery }).send(mail);
    assert.equal(logs.length, 2);
    assert.equal(logs[0]?.includes("secret-token"), false);
    assert.equal(logs[1]?.includes("secret-token"), true);
  } finally {
    log.mock.restore();
  }
});

test("a resend inside 60 s is 429 with the seconds left and stores and mails nothing", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  assert.equal((await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer))).status, 202);
  db.mailCodes[0].sent_at = new Date(NOW.getTime() - 20_000).toISOString();
  resetLimits();
  const again = await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  assert.equal(again.status, 429);
  const body = await readJson(again);
  assert.equal(at(body, "error", "code"), "RATE_LIMITED");
  assert.equal(at(body, "error", "details", "retryAfterSec"), 40);
  assert.equal(sent.length, 1);
  assert.equal(db.signups.length, 1);
  assert.equal(db.mailCodes.length, 1);
  assert.equal(db.mailCodes[0].consumed_at, null);
});

test("a wrong code says how many tries are left, and the sixth try is refused even with the right code", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const right = codeFrom(sent[0]);
  const wrong = right === "000000" ? "111111" : "000000";
  const check = (code: string) => handle(post("/api/v1/auth/email/signup/code", { email: EMAIL, code }), env(), deps(db, mailer));
  for (let left = 4; left >= 0; left--) {
    const res = await check(wrong);
    assert.equal(res.status, 400);
    const body = await readJson(res);
    assert.equal(at(body, "error", "code"), "EMAIL_CODE_INVALID");
    assert.equal(at(body, "error", "details", "attemptsLeft"), left);
  }
  const locked = await check(right);
  assert.equal(locked.status, 429);
  const body = await readJson(locked);
  assert.equal(at(body, "error", "details", "reason"), "TOO_MANY_ATTEMPTS");
  assert.equal(at(body, "error", "details", "maxAttempts"), 5);
  assert.equal(db.tokens.length, 0);
});

test("an expired code is EMAIL_CODE_EXPIRED, a spent one is invalid, and a malformed one is 400 on code", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const check = (body: Record<string, string>) => handle(post("/api/v1/auth/email/signup/code", body), env(), deps(db, mailer));
  const malformed = await check({ email: EMAIL, code: "12345" });
  assert.equal(malformed.status, 400);
  assert.equal(at(await readJson(malformed), "error", "details", "field"), "code");
  const otherEmail = await check({ email: "b@push.app", code: codeFrom(sent[0]) });
  assert.equal(at(await readJson(otherEmail), "error", "code"), "EMAIL_CODE_INVALID");
  db.mailCodes[0].expires_at = NOW.toISOString();
  const expired = await check({ email: EMAIL, code: codeFrom(sent[0]) });
  assert.equal(expired.status, 400);
  assert.equal(at(await readJson(expired), "error", "code"), "EMAIL_CODE_EXPIRED");
  const spent = await check({ email: EMAIL, code: codeFrom(sent[0]) });
  assert.equal(at(await readJson(spent), "error", "code"), "EMAIL_CODE_INVALID");
  assert.equal(db.tokens.length, 0);
});

test("a right code is spent once and an account made meanwhile is EMAIL_TAKEN", async () => {
  resetLimits();
  const sent: Array<Mail> = [];
  const db = createDb();
  const mailer = { send: async (mail: Mail) => { sent.push(mail); } };
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  const code = codeFrom(sent[0]);
  await ticket(db, sent[0]);
  assert.equal(db.mailCodes[0].consumed_at, NOW.toISOString());
  const again = await handle(post("/api/v1/auth/email/signup/code", { email: EMAIL, code }), env(), deps(db, mailer));
  assert.equal(at(await readJson(again), "error", "code"), "EMAIL_CODE_INVALID");

  db.mailCodes[0].sent_at = new Date(NOW.getTime() - 61_000).toISOString();
  resetLimits();
  await handle(post("/api/v1/auth/email/signup", signupBody()), env(), deps(db, mailer));
  db.users.push(userRow({ is_employer: true }));
  const taken = await handle(post("/api/v1/auth/email/signup/code", { email: EMAIL, code: codeFrom(sent[1]) }), env(), deps(db, mailer));
  assert.equal(taken.status, 409);
  assert.equal(at(await readJson(taken), "error", "code"), "EMAIL_TAKEN");
});

test("code checks are limited per IP", async () => {
  resetLimits();
  const db = createDb();
  const query = counted(db);
  const statuses: Array<number> = [];
  for (let i = 0; i < 21; i++) {
    const res = await handle(post("/api/v1/auth/email/signup/code", { email: `a${i}@push.app`, code: "123456" }, { "cf-connecting-ip": "10.0.3.1" }), env(), { query, now: () => NOW });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [...Array(20).fill(400), 429]);
});

test("a link mailed before codes still verifies, and the resend route needs a session now", async () => {
  resetLimits();
  const db = createDb();
  const link = "legacy-link-token";
  db.signups.push({ id: "22222222-2222-4222-8222-222222222222", email: EMAIL, password_hash: null, is_employer: true, display_name: "Ada", consent_reference: false, created_at: NOW.toISOString() });
  db.tokens.push({ id: "33333333-3333-4333-8333-333333333333", user_id: null, signup_id: "22222222-2222-4222-8222-222222222222", kind: "VERIFY", token_hash: await sha256Hex(link), expires_at: new Date(NOW.getTime() + 3_600_000).toISOString(), used_at: null });
  const res = await handle(post("/api/v1/auth/email/verify", { token: link, password: PASSWORD }), env(), deps(db));
  assert.equal(res.status, 200);
  assert.equal(db.users.length, 1);
  const resend = await handle(post("/api/v1/auth/email/verify/resend", { email: EMAIL }), env(), deps(db));
  assert.equal(resend.status, 401);
});

const BUSINESS = { bNo: "1234567890", startDt: "20200101", pNm: "김대표", bNm: "푸시" };
const PHONE = "+821012345678";

const nts = (valid = "01", status = "01"): typeof fetch => (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  const row = url.includes("/validate") ? { valid } : { b_stt_cd: status };
  return new Response(JSON.stringify({ data: [row] }), { status: 200 });
});

const wizard = () => {
  const sent: Array<Mail> = [];
  const texts: Array<{ phone: string; code: string }> = [];
  const db = createDb();
  const run = (path: string, body: unknown, extra: Partial<Deps> = {}, envExtra: Partial<CoreEnv> = {}) => handle(
    post(`/api/v1/auth/email/${path}`, body),
    env({ NTS_SERVICE_KEY: "nts-key", ...envExtra }),
    {
      ...deps(db, { send: async (mail: Mail) => { sent.push(mail); } }, nts()),
      sms: { send: async (phone: string, code: string) => { texts.push({ phone, code }); } },
      ...extra,
    },
  );
  return { db, sent, texts, run };
};

test("the employer wizard runs mail code, business, phone, phone code, password, and lands as ADMIN of its company", async () => {
  resetLimits();
  const { db, sent, texts, run } = wizard();
  assert.equal((await run("signup", signupBody())).status, 202);
  const token = await ticket(db, sent[0]);
  assert.equal(db.signups[0].email_verified_at, NOW.toISOString());

  const early = await run("signup/phone/send", { token, phone: PHONE });
  assert.equal(early.status, 409);
  assert.deepEqual(at(await readJson(early), "error", "details"), { step: "BUSINESS" });
  const tooEarly = await run("verify", { token, password: PASSWORD });
  assert.equal(tooEarly.status, 409);
  assert.equal(at(await readJson(tooEarly), "error", "code"), "SIGNUP_STEP_REQUIRED");
  assert.equal(db.tokens[0].used_at, null);

  const business = await run("signup/business", { token, ...BUSINESS });
  assert.equal(business.status, 200);
  assert.deepEqual(at(await readJson(business), "data"), { bNo: "1234567890", name: "푸시", legalName: null });
  const noPhone = await run("verify", { token, password: PASSWORD });
  assert.deepEqual(at(await readJson(noPhone), "error", "details"), { step: "PHONE" });

  const phoneSent = await run("signup/phone/send", { token, phone: PHONE });
  assert.equal(phoneSent.status, 202);
  assert.equal(texts.length, 1);
  const otherPhone = await run("signup/phone", { token, phone: "+821099998888", code: texts[0].code });
  assert.equal(at(await readJson(otherPhone), "error", "code"), "PHONE_CODE_INVALID");
  const phone = await run("signup/phone", { token, phone: PHONE, code: texts[0].code });
  assert.equal(phone.status, 200);
  assert.equal(db.signups[0].phone_verified_at, NOW.toISOString());

  const done = await run("verify", { token, password: PASSWORD });
  assert.equal(done.status, 200);
  const session = await readJson(done);
  assert.equal(at(session, "data", "user", "accountType"), "EMPLOYER");
  assert.equal(at(session, "data", "user", "companyRole"), "ADMIN");
  assert.equal(db.users[0].is_employer, true);
  assert.equal(db.members[0].role, "ADMIN");
  assert.equal(db.members[0].user_id, db.users[0].id);
  assert.equal(db.companies[0].b_no, "1234567890");
  assert.ok(db.companies[0].verified_at);
  assert.equal(db.signups.length, 0);

  resetLimits();
  const login = await run("login", { email: EMAIL, password: PASSWORD });
  assert.equal(login.status, 200);
  const loggedIn = await readJson(login);
  assert.equal(at(loggedIn, "data", "user", "accountType"), "EMPLOYER");
  assert.equal(at(loggedIn, "data", "user", "companyRole"), "ADMIN");
  assert.equal(at(loggedIn, "data", "user", "companyId"), db.companies[0].id);
});

test("the business step keeps the NTS errors and the one-company-per-number rule", async () => {
  resetLimits();
  const { db, sent, run } = wizard();
  await run("signup", signupBody());
  const token = await ticket(db, sent[0]);
  const mismatch = await run("signup/business", { token, ...BUSINESS }, { fetch: nts("02") });
  assert.equal(mismatch.status, 422);
  assert.deepEqual(at(await readJson(mismatch), "error", "details"), { reason: "MISMATCH" });
  const closed = await run("signup/business", { token, ...BUSINESS }, { fetch: nts("01", "03") });
  assert.deepEqual(at(await readJson(closed), "error", "details"), { reason: "CLOSED" });
  const badNumber = await run("signup/business", { token, ...BUSINESS, bNo: "12-34" });
  assert.deepEqual(at(await readJson(badNumber), "error", "details"), { field: "bNo" });
  const unset = await run("signup/business", { token, ...BUSINESS }, {}, { NTS_SERVICE_KEY: "" });
  assert.equal(unset.status, 503);
  db.companies.push({ id: "44444444-4444-4444-8444-444444444444", b_no: "1234567890" });
  const taken = await run("signup/business", { token, ...BUSINESS });
  assert.equal(taken.status, 409);
  assert.equal(at(await readJson(taken), "error", "code"), "COMPANY_EXISTS");
  assert.equal(db.signups[0].business_verified_at ?? null, null);
  const stranger = await run("signup/business", { token: "nope", ...BUSINESS });
  assert.equal(stranger.status, 401);
});

test("without SMS the phone step is 503 NOT_CONFIGURED and nothing is kept", async () => {
  resetLimits();
  const { db, sent, run } = wizard();
  await run("signup", signupBody());
  const token = await ticket(db, sent[0]);
  await run("signup/business", { token, ...BUSINESS });
  const res = await run("signup/phone/send", { token, phone: PHONE }, { sms: undefined });
  assert.equal(res.status, 503);
  assert.equal(at(await readJson(res), "error", "code"), "NOT_CONFIGURED");
  assert.equal(db.signups[0].phone ?? null, null);
});

test("a link-era token cannot run the wizard steps", async () => {
  resetLimits();
  const { db, run } = wizard();
  const link = "legacy-step-token";
  db.signups.push({ id: "55555555-5555-4555-8555-555555555555", email: EMAIL, password_hash: null, is_employer: true, display_name: "Ada", consent_reference: false, created_at: NOW.toISOString() });
  db.tokens.push({ id: "66666666-6666-4666-8666-666666666666", user_id: null, signup_id: "55555555-5555-4555-8555-555555555555", kind: "VERIFY", token_hash: await sha256Hex(link), expires_at: new Date(NOW.getTime() + 3_600_000).toISOString(), used_at: null });
  const res = await run("signup/business", { token: link, ...BUSINESS });
  assert.equal(res.status, 401);
});

// One typed boundary for response bodies in this test file.
async function readJson(res: Pick<Response, "json">): Promise<Json> {
  const body: Json = await res.json();
  return body;
}

// Walks a JSON path; undefined when any step is missing.
function at(value: Json | undefined, ...path: Array<string | number>): Json | undefined {
  let cur = value;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") {return undefined;}
    cur = Array.isArray(cur) ? cur[Number(key)] : cur[key];
  }
  return cur;
}
