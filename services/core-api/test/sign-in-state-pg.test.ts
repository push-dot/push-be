// A sign-in step says what is open, the same as the two reads would right after. Real routes on a migrated Postgres
// (BILLING_PG_URL); the Apple keys and the SMS codes are made here.
import assert from "node:assert/strict";
import { generateKeyPairSync, createHash, randomInt, randomUUID, sign } from "node:crypto";
import { after, before, test } from "node:test";

import { pkceChallenge } from "../src/crypto.ts";
import type { Query } from "../src/db.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import type { JsonObject } from "../src/json.ts";
import { resetAppleJwks } from "../src/routes/apple-auth.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import { liveApi } from "../test-support/live-api.ts";
import type { LiveApi, Reply } from "../test-support/live-api.ts";

type Claims = Record<string, string | number>;
type Extra = { profilePublic?: boolean | number | string };

const URL_ = process.env.BILLING_PG_URL;
const skip = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const apple = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = apple.publicKey.export({ format: "jwk" });
const APP = "app.push.mobile";
const ENV: CoreEnv = { APP_ENV: "production", APPLE_BUNDLE_ID: APP, AI_SHARED_SECRET: "test-secret" };
const VERIFIER = "verifier-0123456789abcdefghijklmnop";
const RUN = randomUUID();

let api: LiveApi;
before(async () => { if (URL_) {api = await liveApi(URL_, ENV);} });
after(async () => { await api?.pg.close(); });

const b64 = (value: Claims): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const appleToken = (sub: string, nonce: string): string => {
  const claims = { iss: "https://appleid.apple.com", aud: APP, sub, exp: Math.floor(Date.now() / 1000) + 600, nonce: createHash("sha256").update(nonce).digest("hex") };
  const input = `${b64({ alg: "RS256", kid: "apple-1" })}.${b64(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), apple.privateKey).toString("base64url")}`;
};
const appleKeys: typeof fetch = async () => Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });

const appleNative = async (sub: string, extra: Extra = {}): Promise<Reply> => {
  resetAppleJwks();
  const nonce = randomUUID();
  return api.call("POST", "/auth/apple/native", { body: { identityToken: appleToken(sub, nonce), nonce, ...extra }, deps: { fetch: appleKeys } });
};

const exchange = async (sub: string, extra: Extra = {}, accountType = "PERSONAL"): Promise<Reply> => {
  const code = randomUUID();
  await api.run(
    "INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,NULL,$2, now() + interval '1 minute', now(), 'google', $3, $4, true, 'Ada', $5)",
    [code, await pkceChallenge(VERIFIER), sub, `${sub}@sign-in.test`, accountType]);
  return api.call("POST", "/auth/exchange", { body: { code, codeVerifier: VERIFIER, ...extra } });
};

const newPhone = (): string => "+8210" + String(randomInt(1e8)).padStart(8, "0");
const codeFor = async (phone: string): Promise<string> => {
  const id = randomUUID();
  await api.run("UPDATE phone_codes SET consumed_at = now() WHERE phone = $1 AND consumed_at IS NULL", [phone]);
  await api.run("INSERT INTO phone_codes (id, phone, code_hash, expires_at, sent_at) VALUES ($1,$2,$3, now() + interval '3 minutes', now())",
    [id, phone, await sha256Hex(`${id}:123456`)]);
  return "123456";
};
const verify = async (phone: string, extra: Extra = {}, deps?: Partial<Deps>): Promise<Reply> =>
  api.call("POST", "/auth/phone/verify", { body: { phone, code: await codeFor(phone), ...extra }, deps });

const tokenOf = (reply: Reply): string => String(reply.data.accessToken);
const userOf = (reply: Reply): string => String(isJsonObject(reply.data.user) ? reply.data.user.id : "");

/** The two fields against what the reads answer right after. */
const sameAsReads = async (reply: Reply, token = tokenOf(reply)): Promise<{ terms: JsonObject; botAccess: JsonObject }> => {
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const consents = await api.call("GET", "/me/consents", { token });
  const access = await api.call("GET", "/me/bot-access", { token });
  assert.deepEqual(reply.data.terms, consents.data.terms);
  assert.deepEqual(reply.data.botAccess, access.data);
  const { terms, botAccess } = reply.data;
  assert.ok(isJsonObject(terms) && isJsonObject(botAccess));
  return { terms, botAccess };
};

const agree = (userId: string, version: string) => api.run(
  "INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now())", [userId, version]);
const publicOf = async (userId: string): Promise<string> =>
  String((await api.run("SELECT profile_public FROM user_settings WHERE user_id = $1", [userId]))[0]?.profile_public);

/** One value of a part of an answer, as text. */
const field = (value: unknown, key: string): string => String(isJsonObject(value) ? value[key] : undefined);

test("a new account and the same account again, by phone", skip, async () => {
  const phone = newPhone();
  const first = await verify(phone, { profilePublic: false });
  const fields = await sameAsReads(first);
  assert.deepEqual([first.data.created, fields.terms.termsValid, fields.botAccess.status], [true, false, "NONE"]);
  assert.equal(await publicOf(userOf(first)), "false");

  const second = await verify(phone, { profilePublic: true });
  await sameAsReads(second);
  assert.equal(second.data.created, false);
  assert.equal(await publicOf(userOf(first)), "false");
});

test("an older agreement, a waiting list, an admitted account and one that comes back from deletion", skip, async () => {
  const phone = newPhone();
  const id = userOf(await verify(phone));
  await agree(id, "1.0");
  assert.equal((await sameAsReads(await verify(phone))).terms.termsValid, false);

  await api.run("UPDATE user_consents SET terms_version = $2 WHERE user_id = $1", [id, NEWEST_TERMS_VERSION]);
  await api.run("INSERT INTO bot_access (user_id, status, created_at) VALUES ($1, 'WAITLISTED', now())", [id]);
  assert.equal((await sameAsReads(await verify(phone))).botAccess.status, "WAITLISTED");

  await api.run("UPDATE bot_access SET status = 'ADMITTED', source = 'STAFF', admitted_at = now() WHERE user_id = $1", [id]);
  await api.run("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [id]);
  const back = await verify(phone);
  assert.equal((await sameAsReads(back)).botAccess.status, "ADMITTED");
  assert.equal(back.data.restored, true);
});

test("a waiting account that a paid plan now admits is answered as admitted", skip, async () => {
  const phone = newPhone();
  const id = userOf(await verify(phone));
  await agree(id, NEWEST_TERMS_VERSION);
  await api.run("INSERT INTO bot_access (user_id, status, created_at) VALUES ($1, 'WAITLISTED', now())", [id]);
  await api.run("UPDATE users SET plan = 'PRO' WHERE id = $1", [id]);
  assert.equal((await sameAsReads(await verify(phone))).botAccess.status, "ADMITTED");
});

test("Apple and the code exchange, without a phone: a new account takes the choice, an existing one keeps its own", skip, async () => {
  for (const [name, step] of [["apple", appleNative], ["google", exchange]] as const) {
    const sub = `${name}-${RUN}`;
    const first = await step(sub, { profilePublic: false });
    const fields = await sameAsReads(first);
    assert.equal(fields.botAccess.phoneVerified, false, name);
    assert.equal(await publicOf(userOf(first)), "false", name);
    const second = await step(sub, { profilePublic: true });
    await sameAsReads(second);
    assert.equal(await publicOf(userOf(first)), "false", name);
    assert.equal((await step(sub, { profilePublic: "no" })).status, 400, name);
  }
  assert.equal((await verify(newPhone(), { profilePublic: 1 })).status, 400);
});

test("a company account has both fields null", skip, async () => {
  const reply = await exchange(`company-${RUN}`, {}, "EMPLOYER");
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual([reply.data.terms, reply.data.botAccess], [null, null]);
});

test("the contact phone step answers the same two fields", skip, async () => {
  const first = await appleNative(`contact-${RUN}`);
  const phone = newPhone();
  const reply = await api.call("POST", "/me/contact/phone", { token: tokenOf(first), body: { phone, code: await codeFor(phone) } });
  assert.equal((await sameAsReads(reply, tokenOf(first))).botAccess.phoneVerified, true);
});

test("a repeated step reads the two fields anew", skip, async () => {
  const phone = newPhone();
  const body = { phone, code: await codeFor(phone) };
  const key = randomUUID();
  const send = async (): Promise<Reply> => api.call("POST", "/auth/phone/verify", { body, key });
  const first = await send();
  assert.equal(field(first.data.terms, "termsValid"), "false");
  await agree(userOf(first), NEWEST_TERMS_VERSION);
  const again = await send();
  assert.equal((await sameAsReads(again)).terms.termsValid, true);
  assert.equal(again.data.created, true);
});

/** The database, with the consents read lost. */
const lostConsents: Query = (sql, params) => {
  if (sql.startsWith("SELECT reference_data")) {return Promise.reject(new Error("read lost"));}
  return sql.includes("rate_limits") ? Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 }) : api.pg.query(sql, params);
};

test("a failed read leaves the fields out and the person signed in", skip, async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const reply = await verify(newPhone(), {}, { query: lostConsents });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(["terms" in reply.data, "botAccess" in reply.data, typeof reply.data.accessToken], [false, false, "string"]);
  assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /sign-in state not read/);
});

const terms = { age14: true, serviceTerms: true, privacy: true };

test("joinBot joins after the consent, and twice takes one seat", skip, async () => {
  const signedIn = await verify(newPhone());
  const token = tokenOf(signedIn);
  const id = userOf(signedIn);
  const seatsOf = async () => Number((await api.run("SELECT taken FROM bot_open_seats WHERE id = 1"))[0].taken);
  const before = await seatsOf();
  const first = await api.call("PUT", "/me/consents/terms", { token, body: { ...terms, joinBot: true } });
  const second = await api.call("PUT", "/me/consents/terms", { token, body: { ...terms, joinBot: true } });
  for (const reply of [first, second]) {
    await sameAsReads(reply, token);
    assert.deepEqual([field(reply.data.botAccess, "status"), reply.data.botAccessError], ["ADMITTED", undefined]);
  }
  assert.equal(await seatsOf(), before + 1);
  assert.equal((await api.run("SELECT 1 FROM bot_access WHERE user_id = $1", [id])).length, 1);
});

test("a refused join keeps the consent and names the code of the join route", skip, async () => {
  const token = tokenOf(await appleNative(`nophone-${RUN}`));
  const reply = await api.call("PUT", "/me/consents/terms", { token, body: { ...terms, joinBot: true } });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual([reply.data.botAccess, reply.data.botAccessError, field(reply.data.terms, "termsValid")], [null, { code: "PHONE_REQUIRED" }, "true"]);
  assert.equal((await api.call("POST", "/me/bot-access", { token })).code, "PHONE_REQUIRED");

  const unagreed = tokenOf(await verify(newPhone()));
  const early = await api.call("PUT", "/me/consents/terms", { token: unagreed, body: { marketing: false, joinBot: true } });
  assert.deepEqual(early.data.botAccessError, { code: "TERMS_REQUIRED" });
  assert.equal((await api.call("POST", "/me/bot-access", { token: unagreed })).code, "TERMS_REQUIRED");

  const plain = await api.call("PUT", "/me/consents/terms", { token: unagreed, body: { ...terms, joinBot: false } });
  assert.deepEqual(["botAccess" in plain.data, "botAccessError" in plain.data], [false, false]);
  assert.equal((await api.call("PUT", "/me/consents/terms", { token: unagreed, body: { ...terms, joinBot: "yes" } })).status, 400);
});
