// Two employers sign up side by side: each step writes on its own pending row, and a pass works for a day. Mail
// codes of a signed-in person open only for their address and kind. Real routes on a migrated Postgres.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { businessCheckDigit } from "../src/mail/test-mail.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "development", TEST_MAIL_KEEP: "true", AI_SHARED_SECRET: "test-secret" };

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const mails: Array<{ to: string; text: string }> = [];
const texts = new Map<string, string>();
const fakes: Partial<Deps> = {
  mailer: { send: async (mail) => { mails.push(mail); } },
  sms: { send: async (phone, code) => { texts.set(phone, code); } },
};
const mailedCode = (to: string): string => /\d{6}/.exec(mails.filter((mail) => mail.to === to).at(-1)?.text ?? "")?.[0] ?? "";
const post = (path: string, body: unknown, more: { token?: string; deps?: Partial<Deps> } = {}): Promise<Reply> =>
  api.call("POST", path, { body, token: more.token, deps: { ...fakes, ...more.deps } });

const madeUpBusiness = (): string => {
  const head = `000${String(randomInt(1_000_000)).padStart(6, "0")}`;
  return head + String((businessCheckDigit(`${head}0`) + 1) % 10);
};
const newPhone = (): string => `+8210${String(randomInt(100_000_000)).padStart(8, "0")}`;
const business = (token: string) => ({ token, bNo: madeUpBusiness(), startDt: "20200101", pNm: "대표", bNm: "회사" });

/** A signup whose mail code was checked: the pass of the steps and the id of its pending row. */
const started = async (): Promise<{ email: string; token: string; id: string }> => {
  const email = `${randomUUID()}@steps.example`;
  assert.equal((await post("/auth/email/signup", { email, accountType: "EMPLOYER", displayName: "가입", agreeTerms: true, termsVersion: TERMS_VERSION })).status, 202);
  const [row] = await api.run("SELECT id FROM email_signups WHERE email = $1", [email]);
  const checked = await post("/auth/email/signup/code", { email, code: mailedCode(email) });
  assert.equal(checked.status, 200);
  return { email, token: String(checked.data.token), id: String(row.id) };
};

const pending = async (id: string) =>
  (await api.run("SELECT b_no, phone, phone_verified_at IS NOT NULL AS phone_done FROM email_signups WHERE id = $1", [id]))[0];

test("each step writes on the signup of its own pass, and finishing one leaves the other", skip, async () => {
  const [one, two] = [await started(), await started()];
  const sent = business(one.token);
  assert.equal((await post("/auth/email/signup/business", sent)).status, 200);
  assert.deepEqual(await pending(two.id), { b_no: null, phone: null, phone_done: false });
  assert.equal((await post("/auth/email/signup/business", business(two.token))).status, 200);
  assert.equal((await pending(one.id)).b_no, sent.bNo);

  const [mine, theirs] = [newPhone(), newPhone()];
  assert.equal((await post("/auth/email/signup/phone/send", { token: one.token, phone: mine })).status, 202);
  assert.equal((await pending(two.id)).phone, null);
  assert.equal((await post("/auth/email/signup/phone/send", { token: two.token, phone: theirs })).status, 202);
  assert.equal((await pending(one.id)).phone, mine);

  // A code that reached another number does not count for this signup.
  const other = await post("/auth/email/signup/phone", { token: one.token, phone: theirs, code: texts.get(theirs) });
  assert.equal(other.code, "PHONE_CODE_INVALID");

  // Both signups may name one number: the code marks the signup whose pass came with it.
  await api.run("UPDATE email_signups SET phone = $2 WHERE id = $1", [two.id, mine]);
  assert.equal((await post("/auth/email/signup/phone", { token: one.token, phone: mine, code: texts.get(mine) })).status, 200);
  assert.equal((await pending(one.id)).phone_done, true);
  assert.equal((await pending(two.id)).phone_done, false);

  assert.equal((await post("/auth/email/verify", { token: one.token, password: `pw-${randomUUID()}` })).status, 200);
  assert.equal((await pending(one.id)), undefined);
  assert.notEqual(await pending(two.id), undefined);
});

test("a number changed while its code is checked is not marked as checked", skip, async () => {
  const signup = await started();
  await post("/auth/email/signup/business", business(signup.token));
  const phone = newPhone();
  await post("/auth/email/signup/phone/send", { token: signup.token, phone });
  // Another send of the same pass lands between the read of the row and the mark.
  const swap = (q: Query): Query => async (text, params) => {
    if (text.startsWith("UPDATE email_signups SET phone_verified_at")) {await api.run("UPDATE email_signups SET phone = $2 WHERE id = $1", [signup.id, newPhone()]);}
    return q(text, params);
  };
  const { transaction } = api.pg;
  assert.ok(transaction);
  const res = await post("/auth/email/signup/phone", { token: signup.token, phone, code: texts.get(phone) },
    { deps: { transaction: (work) => transaction((q) => work(swap(q))) } });
  assert.equal(res.status, 200);
  assert.equal((await pending(signup.id)).phone_done, false);
});

test("the pass of the steps ends after a day", skip, async () => {
  const signup = await started();
  await api.run("UPDATE email_tokens SET expires_at = now() - interval '1 second' WHERE signup_id = $1", [signup.id]);
  const res = await post("/auth/email/signup/business", business(signup.token));
  assert.equal(res.status, 410);
  assert.equal((await pending(signup.id)).b_no, null);
});

test("a right code of a signup that is gone opens nothing", skip, async () => {
  const email = `${randomUUID()}@steps.example`;
  await post("/auth/email/signup", { email, accountType: "EMPLOYER", displayName: "가입", agreeTerms: true, termsVersion: TERMS_VERSION });
  await api.run("DELETE FROM email_signups WHERE email = $1", [email]);
  assert.equal((await post("/auth/email/signup/code", { email, code: mailedCode(email) })).code, "EMAIL_CODE_INVALID");
});

test("a mailed link that verifies an account leaves other people's signups", skip, async () => {
  const [mine, theirs] = [`${randomUUID()}@steps.example`, `${randomUUID()}@steps.example`];
  const token = randomUUID();
  for (const email of [mine, theirs]) {
    await api.run("INSERT INTO email_signups (id, email, is_employer, display_name, consent_reference, created_at, terms_version) VALUES ($1,$2,true,'가입',false, now(), $3)",
      [randomUUID(), email, TERMS_VERSION]);
  }
  await api.run("INSERT INTO email_tokens (id, signup_id, kind, token_hash, expires_at) SELECT $1, id, 'VERIFY', $2, now() + interval '1 day' FROM email_signups WHERE email = $3",
    [randomUUID(), await sha256Hex(token), mine]);
  assert.equal((await post("/auth/email/verify", { token, password: `pw-${randomUUID()}` })).status, 200);
  const left = await api.run("SELECT email FROM email_signups WHERE email = ANY($1::text[])", [[mine, theirs]]);
  assert.deepEqual(left.map((row) => row.email), [theirs]);
});

const person = async (): Promise<string> => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1::uuid, 'test', $1::uuid::text, '사람')", [id]);
  await api.run("INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,now(),now(),now())", [id, TERMS_VERSION]);
  return (await api.session(id)).access;
};

test("a mailed code verifies only the address it went to, on the screen that asked for it", skip, async () => {
  const token = await person();
  const [mine, other] = [`${randomUUID()}@mail.example`, `${randomUUID()}@mail.example`];
  assert.equal((await post("/me/contact/email/send", { email: mine }, { token })).status, 202);
  const code = mailedCode(mine);
  assert.equal((await post("/me/contact/email", { email: other, code }, { token })).code, "EMAIL_CODE_INVALID");
  assert.equal((await post("/me/company-verification/email", { email: mine }, { token, deps: { now: () => new Date(Date.now() + 61_000) } })).status, 202);
  // The company code is newer, and it closes and replaces nothing of the contact screen.
  assert.equal((await post("/me/contact/email", { email: mine, code: mailedCode(mine) === code ? "000000" : mailedCode(mine) }, { token })).code, "EMAIL_CODE_INVALID");
  assert.equal((await post("/me/contact/email", { email: mine, code }, { token })).status, 200);
});

/** The other request's write lands right after the statement of this one that starts with `after_`. */
const meanwhile = (after_: string, change: string, email: string): Partial<Deps> => ({
  query: async (text, params) => {
    const found = await api.pg.query(text, params);
    if (text.startsWith(after_)) {await api.run(change, [email]);}
    return found;
  },
});

test("a mailed code is tried at most five times and used once, also when two requests arrive together", skip, async () => {
  const token = await person();
  const sendTo = async (email: string): Promise<string> => {
    assert.equal((await post("/me/contact/email/send", { email }, { token, deps: { now: () => new Date(Date.now() + 61_000 * mails.length) } })).status, 202);
    return mailedCode(email);
  };
  const spent = `${randomUUID()}@mail.example`;
  const code = await sendTo(spent);
  assert.equal((await post("/me/contact/email", { email: spent, code }, { token })).status, 200);
  assert.equal((await post("/me/contact/email", { email: spent, code }, { token })).code, "EMAIL_CODE_INVALID");

  const worn = `${randomUUID()}@mail.example`;
  const wornCode = await sendTo(worn);
  const full = await post("/me/contact/email", { email: worn, code: wornCode },
    { token, deps: meanwhile("SELECT id, email, code_hash", "UPDATE contact_email_codes SET attempts = 5 WHERE email = $1", worn) });
  assert.equal(full.code, "RATE_LIMITED");

  const raced = `${randomUUID()}@mail.example`;
  const racedCode = await sendTo(raced);
  const second = await post("/me/contact/email", { email: raced, code: racedCode },
    { token, deps: meanwhile("UPDATE contact_email_codes SET attempts", "UPDATE contact_email_codes SET consumed_at = now() WHERE email = $1", raced) });
  assert.equal(second.code, "EMAIL_CODE_INVALID");
});
