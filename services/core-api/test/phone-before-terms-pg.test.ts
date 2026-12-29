// The phone step before the terms, through sign-in and the whole request path on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };
const TODAY = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
const PUBLISHED: CoreEnv = { ...ENV, TERMS_1_5_PUBLISHED_ON: TODAY };
const AGREE = { age14: true, serviceTerms: true, privacy: true, termsVersion: TERMS_VERSION };
const FLAGS = { age14: true, serviceTerms: true, privacy: true };

let db: BotsPg | undefined;
const made: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("UPDATE documents SET latest_version_id = NULL WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM document_versions WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM documents WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [made]);
  await db.close();
});

type Sent = { body?: JsonObject; token?: string; env?: CoreEnv };
type Answer = { data?: JsonObject & { accessToken?: string; user?: { id: string } }; error?: { code: string; message: string } };
const sms = new Map<string, string>();
const call = async (method: string, path: string, { body, token, env = ENV }: Sent = {}) => {
  resetLimits();
  const headers = new Headers({
    "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`,
  });
  if (token) {headers.set("authorization", `Bearer ${token}`);}
  if (method === "POST") {headers.set("idempotency-key", randomUUID());}
  const res = await handle(new Request(`https://core.example/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) }), env, {
    query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(),
    sms: { send: async (phone: string, code: string) => { sms.set(phone, code); } },
  });
  const text = await res.text();
  const json: Answer = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data, code: json.error?.code, message: json.error?.message };
};

/** What a provider's callback leaves behind, spent on the sign-in the app makes. */
const signIn = async (provider: string, subject: string) => {
  const [code, verifier] = [randomUUID(), "v".repeat(43)];
  await db!.pg.query(
    "INSERT INTO exchange_codes (code, code_challenge, expires_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1, $2, now() + interval '1 minute', now(), $3, $4, $5, true, 'phone first', 'PERSONAL')",
    [code, createHash("sha256").update(verifier).digest("base64url"), provider, subject, `${subject}@phone-first.example`]);
  const res = await call("POST", "/auth/exchange", { body: { code, codeVerifier: verifier } });
  assert.ok(res.data?.accessToken && res.data.user, res.code);
  made.push(res.data.user.id);
  return { id: res.data.user.id, token: res.data.accessToken };
};

const freshPhone = (): string => `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
const sendCode = async (phone: string): Promise<string> => {
  assert.equal((await call("POST", "/auth/phone/send", { body: { phone } })).status, 202);
  return sms.get(phone)!;
};
const verifyPhone = async (token: string): Promise<void> => {
  const phone = freshPhone();
  const code = await sendCode(phone);
  const res = await call("POST", "/me/contact/phone", { token, body: { phone, code } });
  assert.equal(res.status, 200, res.code);
};
const phoneVerified = async (token: string): Promise<boolean> => {
  const res = await call("GET", "/me/bot-access", { token });
  assert.equal(res.status, 200, res.code);
  assert.equal(typeof res.data?.phoneVerified, "boolean");
  return res.data?.phoneVerified === true;
};
const closed = async (token: string): Promise<void> => {
  const res = await call("GET", "/me/settings", { token });
  assert.deepEqual([res.status, res.code], [403, "TERMS_REQUIRED"]);
};
const agree = async (token: string): Promise<void> => {
  const res = await call("PUT", "/me/consents/terms", { token, body: AGREE });
  assert.equal(res.status, 200, res.code);
  assert.equal((await call("GET", "/me/settings", { token })).status, 200);
};

const userRow = async (id: string) => (await db!.pg.query("SELECT country, phone FROM users WHERE id = $1", [id])).rows[0];
const consentRows = async (id: string) => (await db!.pg.query("SELECT 1 FROM user_consents WHERE user_id = $1", [id])).rows;

for (const provider of ["google", "apple"]) {
  test(`${provider}: a country outside Korea opens the app with no phone`, SKIP, async () => {
    const subject = randomUUID();
    const { id, token } = await signIn(provider, subject);
    const early = await call("PUT", "/me/contact/country", { token, env: PUBLISHED, body: { country: "US" } });
    assert.deepEqual([early.status, early.code], [403, "TERMS_REQUIRED"]);
    const saved = await call("PUT", "/me/consents/terms", {
      token, env: PUBLISHED, body: { ...FLAGS, termsVersion: "1.5", country: "US", joinBot: true },
    });
    const botAccess = saved.data?.botAccess;
    assert.equal(saved.status, 200, saved.code);
    assert.equal(isJsonObject(botAccess) && botAccess.phoneVerified, true);
    assert.equal(saved.data?.botAccessError, undefined);
    assert.deepEqual([await userRow(id)].map((row) => [row?.country, row?.phone]), [["US", null]]);
    const again = await signIn(provider, subject);
    assert.equal(again.id, id);
    assert.equal(await phoneVerified(again.token), true);
  });
}

test("Korea still needs a phone, and a bad country code is rejected", SKIP, async () => {
  const { token } = await signIn("google", randomUUID());
  const agreed = await call("PUT", "/me/consents/terms", { token, env: PUBLISHED, body: { ...FLAGS, termsVersion: "1.5" } });
  assert.equal(agreed.status, 200, agreed.code);
  const korea = await call("PUT", "/me/contact/country", { token, env: PUBLISHED, body: { country: "KR" } });
  assert.equal(korea.status, 200, korea.code);
  assert.equal(await phoneVerified(token), false);
  const bodies: Array<JsonObject> = [{ country: "us" }, { country: "XX" }, {}];
  for (const body of bodies) {
    const bad = await call("PUT", "/me/contact/country", { token, env: PUBLISHED, body });
    assert.deepEqual([bad.status, bad.code], [400, "VALIDATION_ERROR"], JSON.stringify(body));
  }
});

test("a country on terms 1.3, without 1.5, or from GitHub is not stored", SKIP, async () => {
  const older = await signIn("google", randomUUID());
  const held = await call("PUT", "/me/consents/terms", { token: older.token, env: PUBLISHED, body: { ...FLAGS, termsVersion: "1.3", country: "US" } });
  assert.deepEqual([held.status, held.code], [403, "TERMS_REQUIRED"]);
  assert.equal((await consentRows(older.id)).length, 0);
  assert.equal((await userRow(older.id))?.country, null);

  const unset = await signIn("google", randomUUID());
  const blocked = await call("PUT", "/me/consents/terms", { token: unset.token, body: { ...FLAGS, termsVersion: "1.3", country: "US" } });
  assert.deepEqual([blocked.status, blocked.code], [403, "PHONE_REQUIRED"]);
  assert.equal((await consentRows(unset.id)).length, 0);
  assert.equal((await userRow(unset.id))?.country, null);

  const github = await signIn("github", randomUUID());
  const refused = await call("PUT", "/me/consents/terms", { token: github.token, env: PUBLISHED, body: { ...FLAGS, termsVersion: "1.5", country: "US" } });
  assert.deepEqual([refused.status, refused.code], [403, "PHONE_REQUIRED"]);
  assert.equal((await consentRows(github.id)).length, 0);
  assert.equal((await userRow(github.id))?.country, null);

  const bare = await signIn("google", randomUUID());
  const invalid = await call("PUT", "/me/consents/terms", { token: bare.token, env: PUBLISHED, body: { country: "US", marketing: true } });
  assert.equal(invalid.status, 400, invalid.code);
  assert.equal((await consentRows(bare.id)).length, 0);
});

test("an account that agreed to 1.5 can store the country next", SKIP, async () => {
  const { id, token } = await signIn("google", randomUUID());
  const agreed = await call("PUT", "/me/consents/terms", { token, env: PUBLISHED, body: { ...FLAGS, termsVersion: "1.5" } });
  assert.equal(agreed.status, 200, agreed.code);
  const saved = await call("PUT", "/me/contact/country", { token, env: PUBLISHED, body: { country: "US" } });
  assert.equal(saved.status, 200, saved.code);
  assert.equal(saved.data?.country, "US");
  assert.equal((await userRow(id))?.country, "US");
  assert.equal(await phoneVerified(token), true);
});

for (const provider of ["google", "apple", "github"]) {
  test(`${provider}: a new account verifies the phone, then agrees to the terms`, SKIP, async () => {
    const { token } = await signIn(provider, randomUUID());
    assert.equal(await phoneVerified(token), false);
    await verifyPhone(token);
    assert.equal(await phoneVerified(token), true);
    await closed(token);
    await agree(token);
  });

  test(`${provider}: stopped after the phone, the next sign-in only needs the terms`, SKIP, async () => {
    const subject = randomUUID();
    const first = await signIn(provider, subject);
    await verifyPhone(first.token);
    const second = await signIn(provider, subject);
    assert.equal(second.id, first.id);
    assert.equal(await phoneVerified(second.token), true);
    await closed(second.token);
    await agree(second.token);
  });

  test(`${provider}: stopped before the phone, the next sign-in still asks for it`, SKIP, async () => {
    const subject = randomUUID();
    const first = await signIn(provider, subject);
    const second = await signIn(provider, subject);
    assert.equal(second.id, first.id);
    assert.equal(await phoneVerified(second.token), false);
  });

  test(`${provider}: the terms before the phone still work`, SKIP, async () => {
    const { token } = await signIn(provider, randomUUID());
    await agree(token);
    await verifyPhone(token);
    assert.equal(await phoneVerified(token), true);
  });
}

const CLOSED: Array<[string, string]> = [
  ["GET", "/me/contact"], ["DELETE", "/me/contact/phone"], ["POST", "/me/contact/email/send"], ["POST", "/me/contact/email"],
  ["POST", "/me/bot-access"], ["POST", "/me/bot-access/redeem"], ["GET", "/me/bot-access/invites"], ["POST", "/me/bot-access/invites"],
  ["GET", "/bots"], ["POST", "/conversations"], ["GET", "/me/settings"], ["POST", "/sources"],
];

test("every other route stays closed before the terms", SKIP, async () => {
  const { token } = await signIn("google", randomUUID());
  await verifyPhone(token);
  const answers = await Promise.all(CLOSED.map(async ([method, path]) => {
    const res = await call(method, path, { token, body: method === "POST" ? {} : undefined });
    return `${method} ${path} ${res.status} ${res.code}`;
  }));
  assert.deepEqual(answers, CLOSED.map(([method, path]) => `${method} ${path} 403 TERMS_REQUIRED`));
});

/** An account that signs in by phone alone, with one document. */
const phoneOwner = async (phone: string): Promise<string> => {
  const [id, docId, versionId] = [randomUUID(), randomUUID(), randomUUID()];
  made.push(id);
  await db!.pg.query("INSERT INTO users (id, provider, provider_subject, display_name, phone) VALUES ($1, 'phone', $2, 'owner', $2)", [id, phone]);
  await db!.pg.query("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [id, phone]);
  await db!.pg.query("INSERT INTO documents (id, user_id, application_id, title, kind, template, latest_version_id) VALUES ($1, $2, NULL, '이력서', 'RESUME', 'MODERN', $3)", [docId, id, versionId]);
  await db!.pg.query("INSERT INTO document_versions (id, user_id, document_id, application_id, number, content) VALUES ($1, $2, $3, NULL, 1, '{\"type\":\"doc\"}'::jsonb)", [versionId, id, docId]);
  return id;
};
const rows = async (sql: string, params: Array<unknown>) => (await db!.pg.query(sql, params)).rows;
const documentsOf = async (id: string): Promise<number> => (await rows("SELECT 1 FROM documents WHERE user_id = $1", [id])).length;

test("a taken number: nothing moves before the terms, and the same code moves after them", SKIP, async () => {
  const phone = freshPhone();
  const owner = await phoneOwner(phone);
  const { id, token } = await signIn("google", randomUUID());
  const code = await sendCode(phone);
  const verify = (body: JsonObject) => call("POST", "/me/contact/phone", { token, body: { phone, ...body } });
  const codeRows = () => rows("SELECT * FROM phone_codes WHERE phone = $1", [phone]);
  const ownerRows = () => rows("SELECT phone, deletion_requested_at FROM users WHERE id = $1", [owner]);

  const taken = await verify({ code });
  assert.deepEqual([taken.status, taken.code], [409, "PHONE_TAKEN"]);
  const [codesBefore, ownerBefore] = [await codeRows(), await ownerRows()];

  // The wrong code too: the answer comes before the code is looked at, so it costs no attempt.
  for (const tried of [code, code === "000000" ? "111111" : "000000"]) {
    const early = await verify({ code: tried, moveDocuments: true });
    assert.deepEqual([early.status, early.code, early.message], [403, "TERMS_REQUIRED", "terms and age confirmation are required"]);
  }
  assert.deepEqual(await codeRows(), codesBefore);
  assert.deepEqual(await ownerRows(), ownerBefore);
  assert.deepEqual([await documentsOf(owner), await documentsOf(id)], [1, 0]);

  await agree(token);
  const moved = await verify({ code, moveDocuments: true });
  assert.equal(moved.status, 200, moved.code);
  assert.deepEqual([moved.data?.phone, moved.data?.moved], [phone, { documents: 1, files: 0 }]);
  assert.equal(await documentsOf(id), 1);
});

test("reading the access of a waitlisted account without valid terms changes nothing", SKIP, async () => {
  const { id, token } = await signIn("google", randomUUID());
  await agree(token);
  await verifyPhone(token);
  await db!.pg.query("INSERT INTO bot_access (user_id, status, created_at) VALUES ($1, 'WAITLISTED', now())", [id]);
  await db!.pg.query("UPDATE user_consents SET terms_version = '0.1' WHERE user_id = $1", [id]);
  const open: CoreEnv = { ...ENV, BOT_ACCESS_OPEN: "true" };
  const row = () => rows("SELECT * FROM bot_access WHERE user_id = $1", [id]);
  const before_ = await row();

  const read = await call("GET", "/me/bot-access", { token, env: open });
  assert.deepEqual([read.status, read.data?.status], [200, "WAITLISTED"]);
  assert.deepEqual(await row(), before_);

  await agree(token);
  assert.equal((await call("GET", "/me/bot-access", { token, env: open })).data?.status, "ADMITTED");
});

test("an employer account has no push-bot access and no phone step", SKIP, async () => {
  const employer = await db!.employer("앞단회사", `${randomUUID()}@phone-first.example`);
  await db!.pg.query(
    "INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now()) ON CONFLICT (user_id) DO NOTHING",
    [employer.id, TERMS_VERSION]);
  const read = await db!.call(employer, "GET", "/me/bot-access");
  const verify = await db!.call(employer, "POST", "/me/contact/phone", { phone: freshPhone(), code: "123456" });
  assert.deepEqual([read.status, read.error?.code, verify.status, verify.error?.code], [403, "FORBIDDEN", 403, "FORBIDDEN"]);
});
