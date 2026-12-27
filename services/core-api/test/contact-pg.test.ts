// The contact an apply needs (a phone and an email, each checked by a code) and the move of documents from the
// account that already holds the phone. Real Postgres (BILLING_PG_URL), where the copy statement runs for real.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Deps } from "../src/handler.ts";
import type { Mail } from "../src/mail/mailer.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

/** A personal account the way a fresh social login leaves it: no phone and no contact email. */
const bare = async (email: string | null = null): Promise<Person> => {
  const user = await db!.person("FREE");
  await db!.pg.query("UPDATE users SET phone = NULL, contact_email = NULL, contact_email_verified_at = NULL, email = $2, email_verified_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END WHERE id = $1", [user.id, email]);
  return user;
};

const freshPhone = (): string => `+8210${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

const smsTo = (codes: Array<string>) => ({ sms: { send: async (_phone: string, code: string) => { codes.push(code); } } });
const mailTo = (mails: Array<Mail>) => ({ mailer: { send: async (mail: Mail) => { mails.push(mail); } } });

test("apply waits for a checked phone and email, then goes through", { skip: URL_ ? false : SKIP }, async () => {
  const login = `ada-${crypto.randomUUID()}@push.app`;
  const user = await bare(login);
  const posting = await db!.posting("연락처회사");
  const blocked = await db!.call(user, "POST", `/postings/${posting}/apply`, { documentIds: [], sourceIds: [] });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.error?.code, "CONTACT_REQUIRED");
  assert.deepEqual(blocked.error?.details.missing, ["PHONE", "EMAIL"]);

  const contact = await db!.call(user, "GET", "/me/contact");
  assert.deepEqual(contact.data, { phone: null, email: null, loginEmail: login });

  const codes: Array<string> = [];
  const phone = freshPhone();
  assert.equal((await db!.call(user, "POST", "/auth/phone/send", { phone }, smsTo(codes))).status, 202);
  const verified = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0] });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.phone, phone);

  // The verified login email is saved without a code.
  const mails: Array<Mail> = [];
  const same = await db!.call(user, "POST", "/me/contact/email/send", { email: login.toUpperCase() }, mailTo(mails));
  assert.equal(same.status, 200);
  assert.deepEqual(same.data, { email: login, verified: true });
  assert.equal(mails.length, 0);

  const applied = await db!.call(user, "POST", `/postings/${posting}/apply`, { documentIds: [], sourceIds: [] });
  assert.equal(applied.status, 201);
});

test("another email is saved only with the mailed code", { skip: URL_ ? false : SKIP }, async () => {
  const user = await bare(`login-${crypto.randomUUID()}@push.app`);
  const mails: Array<Mail> = [];
  const sent = await db!.call(user, "POST", "/me/contact/email/send", { email: "work@push.app" }, mailTo(mails));
  assert.equal(sent.status, 202);
  assert.equal(mails[0]?.to, "work@push.app");
  const code = /(\d{6})/.exec(mails[0]?.text ?? "")?.[1] ?? "";
  assert.equal(code.length, 6);

  const again = await db!.call(user, "POST", "/me/contact/email/send", { email: "work@push.app" }, mailTo(mails));
  assert.equal(again.status, 429);

  const wrong = await db!.call(user, "POST", "/me/contact/email", { email: "work@push.app", code: code === "000000" ? "111111" : "000000" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.error?.code, "EMAIL_CODE_INVALID");
  assert.equal(wrong.error?.details.attemptsLeft, 4);
  const otherEmail = await db!.call(user, "POST", "/me/contact/email", { email: "else@push.app", code });
  assert.equal(otherEmail.error?.code, "EMAIL_CODE_INVALID");

  const ok = await db!.call(user, "POST", "/me/contact/email", { email: "work@push.app", code });
  assert.equal(ok.status, 200);
  assert.equal((await db!.call(user, "GET", "/me/contact")).data.email, "work@push.app");
  const reused = await db!.call(user, "POST", "/me/contact/email", { email: "work@push.app", code });
  assert.equal(reused.status, 400);
});

test("a phone held by a phone-only account is found after the code, and moving copies its documents", { skip: URL_ ? false : SKIP }, async () => {
  const owner = await bare();
  const phone = freshPhone();
  await db!.pg.query("UPDATE users SET phone = $2, provider = 'phone', provider_subject = $2 WHERE id = $1", [owner.id, phone]);
  await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [owner.id, phone]);
  const docId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  await db!.pg.query("INSERT INTO documents (id, user_id, application_id, title, kind, template, latest_version_id) VALUES ($1, $2, NULL, '이력서', 'RESUME', 'MODERN', $3)", [docId, owner.id, versionId]);
  await db!.pg.query("INSERT INTO document_versions (id, user_id, document_id, application_id, number, content) VALUES ($1, $2, $3, NULL, 1, '{\"type\":\"doc\"}'::jsonb)", [versionId, owner.id, docId]);
  await db!.pg.query("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path, text_quality) VALUES (gen_random_uuid(), $1, 'a.pdf', 'application/pdf', 3, 'x', 'k/a.pdf', 'READABLE')", [owner.id]);

  const user = await bare();
  const codes: Array<string> = [];
  await db!.call(user, "POST", "/auth/phone/send", { phone }, smsTo(codes));
  const conflict = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0] });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error?.code, "PHONE_TAKEN");
  assert.equal(conflict.error?.details.canMoveDocuments, true);

  const moved = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0], moveDocuments: true });
  assert.equal(moved.status, 200);
  assert.deepEqual([moved.data.phone, moved.data.moved], [phone, { documents: 1, files: 1 }]);

  // A copy of a looked-at file is a looked-at file: it can be downloaded and sent.
  const copied = await db!.pg.query("SELECT text_quality FROM sources WHERE user_id = $1", [user.id]);
  assert.deepEqual(copied.rows.map((row) => row.text_quality), ["READABLE"]);
  const mine = await db!.pg.query("SELECT d.title, d.application_id, v.content FROM documents d JOIN document_versions v ON v.id = d.latest_version_id WHERE d.user_id = $1", [user.id]);
  assert.equal(mine.rows.length, 1);
  assert.equal(mine.rows[0].title, "이력서");
  assert.equal(mine.rows[0].application_id, null);
  const phones = await db!.pg.query("SELECT id, phone FROM users WHERE id = ANY($1::uuid[]) ORDER BY id", [[owner.id, user.id]]);
  assert.deepEqual(Object.fromEntries(phones.rows.map((row) => [String(row.id), row.phone])), { [owner.id]: null, [user.id]: phone });
  const logins = await db!.pg.query("SELECT user_id FROM user_identities WHERE provider = 'phone' AND provider_subject = $1", [phone]);
  assert.deepEqual(logins.rows.map((row) => String(row.user_id)), [user.id]);
  // The owner keeps its own rows.
  assert.equal((await db!.pg.query("SELECT 1 FROM documents WHERE user_id = $1", [owner.id])).rows.length, 1);

  for (const id of [owner.id, user.id]) {
    await db!.pg.query("UPDATE documents SET latest_version_id = NULL WHERE user_id = $1", [id]);
    await db!.pg.query("DELETE FROM document_versions WHERE user_id = $1", [id]);
    await db!.pg.query("DELETE FROM documents WHERE user_id = $1", [id]);
    await db!.pg.query("DELETE FROM sources WHERE user_id = $1", [id]);
  }
});

test("a phone held by an account with another login moves without its documents", { skip: URL_ ? false : SKIP }, async () => {
  const owner = await bare();
  const phone = freshPhone();
  await db!.pg.query("UPDATE users SET phone = $2 WHERE id = $1", [owner.id, phone]);
  await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [owner.id, phone]);
  await db!.pg.query("INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path) VALUES (gen_random_uuid(), $1, 'a.pdf', 'application/pdf', 3, 'x', 'k/a.pdf')", [owner.id]);

  const user = await bare();
  const codes: Array<string> = [];
  await db!.call(user, "POST", "/auth/phone/send", { phone }, smsTo(codes));
  const conflict = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0] });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error?.details.canMoveDocuments, false);

  const moved = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0], moveDocuments: true });
  assert.equal(moved.status, 200);
  assert.deepEqual([moved.data.phone, moved.data.moved], [phone, { documents: 0, files: 0 }]);
  assert.equal((await db!.pg.query("SELECT 1 FROM sources WHERE user_id = $1", [user.id])).rows.length, 0);
  assert.equal((await db!.pg.query("SELECT phone FROM users WHERE id = $1", [owner.id])).rows[0].phone, null);
  await db!.pg.query("DELETE FROM sources WHERE user_id = $1", [owner.id]);
});

/** A phone-only account holding a fresh number and its phone login, ready to be moved. */
const phoneOnly = async (): Promise<{ owner: Person; phone: string }> => {
  const owner = await bare();
  const phone = freshPhone();
  await db!.pg.query("UPDATE users SET phone = $2, provider = 'phone', provider_subject = $2 WHERE id = $1", [owner.id, phone]);
  await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [owner.id, phone]);
  return { owner, phone };
};

test("a phone login taken by another account mid-move answers PHONE_TAKEN inside the transaction", { skip: URL_ ? false : SKIP }, async () => {
  // The holder has the number but no phone login, so this move deletes no login row a rival insert would wait on.
  const owner = await bare();
  const phone = freshPhone();
  await db!.pg.query("UPDATE users SET phone = $2 WHERE id = $1", [owner.id, phone]);
  const rival = await bare();
  const user = await bare();
  const codes: Array<string> = [];
  await db!.call(user, "POST", "/auth/phone/send", { phone }, smsTo(codes));
  // Another connection commits the same phone login right before this transaction inserts it.
  const transaction: NonNullable<Deps["transaction"]> = (work) => db!.pg.transaction!((q) => work(async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO user_identities")) {
      await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [rival.id, phone]);
    }
    return q(sql, params);
  }));
  const moved = await db!.call(user, "POST", "/me/contact/phone", { phone, code: codes[0], moveDocuments: true }, { transaction });
  assert.equal(moved.status, 409);
  assert.equal(moved.error?.code, "PHONE_TAKEN");
  const phones = await db!.pg.query("SELECT id, phone, deletion_requested_at FROM users WHERE id = ANY($1::uuid[])", [[owner.id, user.id]]);
  const byId = Object.fromEntries(phones.rows.map((row) => [String(row.id), row]));
  assert.equal(byId[owner.id].phone, phone);
  assert.equal(byId[owner.id].deletion_requested_at, null);
  assert.equal(byId[user.id].phone, null);
});

test("two quick move submits move once and keep the other account marked for deletion", { skip: URL_ ? false : SKIP }, async () => {
  const { owner, phone } = await phoneOnly();
  const user = await bare();
  const codes: Array<string> = [];
  await db!.call(user, "POST", "/auth/phone/send", { phone }, smsTo(codes));
  const body = { phone, code: codes[0], moveDocuments: true };
  // Both requests pass the code check before either transaction starts.
  let arrived = 0;
  let release: (() => void) | undefined;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const transaction: NonNullable<Deps["transaction"]> = async (work) => {
    arrived += 1;
    if (arrived === 2) {release?.();}
    await both;
    return db!.pg.transaction!(work);
  };
  const calls = [1, 2].map(() => db!.call(user, "POST", "/me/contact/phone", body, { transaction }));
  await Promise.race([both, ...calls.map((call) => call.then((res) => {
    release?.();
    assert.fail(`a request ended before both reached the transaction: ${res.status} ${res.error?.code}`);
  }))]);
  const answers = await Promise.all(calls);
  assert.deepEqual(answers.map((res) => res.status).sort((a, b) => a - b), [200, 400]);
  const row = (await db!.pg.query("SELECT deletion_requested_at FROM users WHERE id = $1", [owner.id])).rows[0];
  assert.notEqual(row.deletion_requested_at, null);
  assert.equal((await db!.pg.query("SELECT phone FROM users WHERE id = $1", [user.id])).rows[0].phone, phone);
});

test("a contact email is deleted, and deleting it again is fine", { skip: URL_ ? false : SKIP }, async () => {
  const user = await bare();
  await db!.pg.query("UPDATE users SET contact_email = 'gone@push.app', contact_email_verified_at = now() WHERE id = $1", [user.id]);
  for (const purpose of ["CONTACT", "COMPANY"]) {
    await db!.pg.query("INSERT INTO contact_email_codes (id, user_id, email, code_hash, expires_at, sent_at, purpose) VALUES (gen_random_uuid(), $1, 'gone@push.app', 'h', now(), now() - interval '2 minutes', $2)", [user.id, purpose]);
  }
  for (let i = 0; i < 2; i += 1) {
    const gone = await db!.call(user, "DELETE", "/me/contact/email");
    assert.equal(gone.status, 200);
    assert.equal(gone.data.email, null);
  }
  const { rows } = await db!.pg.query("SELECT contact_email, contact_email_verified_at FROM users WHERE id = $1", [user.id]);
  assert.deepEqual([rows[0].contact_email, rows[0].contact_email_verified_at], [null, null]);
  const codes = await db!.pg.query("SELECT purpose FROM contact_email_codes WHERE user_id = $1", [user.id]);
  assert.deepEqual(codes.rows.map((row) => row.purpose), ["COMPANY"]);
});

test("deleting the contact email right after a code was sent removes the address, closes the code and keeps the resend wait", { skip: URL_ ? false : SKIP }, async () => {
  const user = await bare();
  const mails: Array<Mail> = [];
  assert.equal((await db!.call(user, "POST", "/me/contact/email/send", { email: "work@push.app" }, mailTo(mails))).status, 202);
  assert.equal((await db!.call(user, "DELETE", "/me/contact/email")).status, 200);
  const { rows } = await db!.pg.query("SELECT email FROM contact_email_codes WHERE user_id = $1", [user.id]);
  assert.deepEqual(rows.map((row) => row.email), [""]);
  assert.equal((await db!.call(user, "POST", "/me/contact/email", { email: "work@push.app", code: /(\d{6})/.exec(mails[0]?.text ?? "")?.[1] ?? "" })).error?.code, "EMAIL_CODE_INVALID");
  assert.equal((await db!.call(user, "POST", "/me/contact/email/send", { email: "work@push.app" }, mailTo(mails))).status, 429);
});

test("a phone that is the only login stays; with another login nothing of the number stays in the account", { skip: URL_ ? false : SKIP }, async () => {
  const { owner, phone } = await phoneOnly();
  const kept = await db!.call(owner, "DELETE", "/me/contact/phone");
  assert.equal(kept.status, 409);
  assert.equal(kept.error?.code, "PHONE_IS_LOGIN");
  assert.equal((await db!.call(owner, "GET", "/me/contact")).data.phone, phone);

  const subject = `g-${crypto.randomUUID()}`;
  await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'google', $2)", [owner.id, subject]);
  for (let i = 0; i < 2; i += 1) {
    const gone = await db!.call(owner, "DELETE", "/me/contact/phone");
    assert.equal(gone.status, 200);
    assert.equal(gone.data.phone, null);
  }
  const { rows } = await db!.pg.query("SELECT provider, provider_subject, phone FROM users WHERE id = $1", [owner.id]);
  assert.deepEqual([rows[0].provider, rows[0].provider_subject, rows[0].phone], ["google", subject, null]);
  const logins = await db!.pg.query("SELECT provider FROM user_identities WHERE user_id = $1", [owner.id]);
  assert.deepEqual(logins.rows.map((row) => row.provider), ["google"]);
});
