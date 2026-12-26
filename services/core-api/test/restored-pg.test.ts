// `restored` in the answer of a sign-in that took back a requested account deletion. Real routes on a migrated
// Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomInt, randomUUID, sign } from "node:crypto";
import { after, test } from "node:test";

import { pkceChallenge } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { hashPassword } from "../src/mail/password.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { resetAppleJwks } from "../src/routes/apple-auth.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const PASSWORD = "a-long-password-1";
const VERIFIER = "restored-verifier-0123456789abcdef";
const BUNDLE = "app.push.mobile";
const REVIEW_PHONE = `+8210${randomInt(10_000_000, 99_999_999)}`;
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret", BOT_REVIEW_PHONE: REVIEW_PHONE, BOT_REVIEW_CODE: "246810", APPLE_BUNDLE_ID: BUNDLE };
const T0 = Date.now();
const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

const apple = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = apple.publicKey.export({ format: "jwk" });
const fetchImpl: typeof fetch = async () => Response.json({ keys: [{ kty: "RSA", kid: "apple-1", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });

let pg: LivePg | undefined;
const users: Array<string> = [];
const companies: Array<string> = [];
const phones = [REVIEW_PHONE];
const subjects: Array<string> = [];
const keys: Array<string> = [];
after(async () => {
  if (!pg) {return;}
  await pg.query("DELETE FROM sign_in_repeats WHERE key = ANY($1::uuid[])", [keys]);
  await pg.query("DELETE FROM users WHERE id = ANY($1::uuid[]) OR phone = ANY($2::text[]) OR provider_subject = ANY($3::text[])", [users, phones, subjects]);
  await pg.query("DELETE FROM companies WHERE id = ANY($1::uuid[])", [companies]);
  await pg.close();
});

const sent = new Map<string, string>();
type Body = { [field: string]: string | boolean };
type Session = { restored?: boolean; refreshToken?: string; user?: { id: string } };
const post = async (path: string, body: Body, { key, now = at(0) }: { key?: string; now?: Date } = {}): Promise<Session> => {
  resetLimits();
  resetAppleJwks();
  pg ??= await livePg(URL_ ?? "");
  const headers = new Headers({ "content-type": "application/json" });
  if (key) {headers.set("idempotency-key", key);}
  const res = await handle(new Request("https://core.example/api/v1/auth/" + path, { method: "POST", headers, body: JSON.stringify(body) }), ENV, {
    // The rate limit is faked: its rows are shared with every other test file of the database.
    query: (sql, params) => (sql.includes("rate_limits") ? Promise.resolve({ rows: [{ hits: 1 }], rowCount: 1 }) : pg!.query(sql, params)),
    transaction: pg.transaction, fetch: fetchImpl, now: () => now,
    sms: { send: async (phone, code) => { sent.set(phone, code); } },
  });
  const json: { data?: Session } = await res.json();
  assert.ok(res.status < 300, `${path}: ${res.status} ${JSON.stringify(json)}`);
  return json.data ?? {};
};

const rows = async (sql: string, params: Array<unknown>) => { pg ??= await livePg(URL_ ?? ""); return (await pg.query(sql, params)).rows; };
const markForDeletion = async (id: string): Promise<void> => { await rows("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [id]); };
const waits = async (id: string): Promise<boolean> => (await rows("SELECT deletion_requested_at FROM users WHERE id = $1", [id]))[0]?.deletion_requested_at !== null;

const account = async (fields: { provider: string; subject?: string; email?: string; phone?: string; employer?: boolean; password?: boolean }): Promise<string> => {
  const id = randomUUID();
  users.push(id);
  await rows("INSERT INTO users (id, provider, provider_subject, display_name, email, email_verified_at, phone, is_employer, password_hash) VALUES ($1,$2,$3,'r',$4,now(),$5,$6,$7)",
    [id, fields.provider, fields.subject ?? id, fields.email ?? null, fields.phone ?? null, fields.employer ?? false, fields.password ? await hashPassword(PASSWORD) : null]);
  return id;
};
const emailAccount = async (employer = false) => {
  const email = `${randomUUID()}@restored.example`;
  return { email, id: await account({ provider: "email", email, employer, password: true }) };
};

/** A never-marked sign-in says false, then a marked one says true and the account is back. */
const both = async (id: string, signIn: () => Promise<Session>): Promise<void> => {
  assert.equal((await signIn()).restored, false);
  await markForDeletion(id);
  const session = await signIn();
  assert.equal(session.restored, true);
  assert.equal(session.user?.id, id);
  assert.equal(await waits(id), false);
};

const reviewLogin = (options?: { key?: string; now?: Date }) => post("phone/verify", { phone: REVIEW_PHONE, code: "246810" }, options);

const exchange = async (rec: { userId: string; subject: string; email: string; employer: boolean }): Promise<Session> => {
  const code = randomUUID();
  await rows("INSERT INTO exchange_codes (code, user_id, code_challenge, expires_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1,$2,$3,$4,'google',$5,$6,true,'r',$7)",
    [code, rec.userId, await pkceChallenge(VERIFIER), at(60).toISOString(), rec.subject, rec.email, rec.employer ? "EMPLOYER" : "PERSONAL"]);
  return post("exchange", { code, codeVerifier: VERIFIER });
};

const b64 = (value: { [field: string]: string | number }): string => Buffer.from(JSON.stringify(value)).toString("base64url");

const appleNative = async (subject: string): Promise<Session> => {
  const nonce = randomUUID();
  const claims = { iss: "https://appleid.apple.com", aud: BUNDLE, sub: subject, exp: Math.floor(T0 / 1000) + 600, jti: randomUUID(), nonce: createHash("sha256").update(nonce).digest("hex") };
  const input = `${b64({ alg: "RS256", kid: "apple-1" })}.${b64(claims)}`;
  return post("apple/native", { identityToken: `${input}.${sign("sha256", Buffer.from(input), apple.privateKey).toString("base64url")}`, nonce });
};

test("email login says restored for ten minutes after the sign-in that took the deletion back", SKIP, async () => {
  const { email, id } = await emailAccount();
  const login = (now?: Date) => post("email/login", { email, password: PASSWORD }, { now });
  await both(id, login);
  assert.equal((await login(at(9))).restored, true);
  assert.equal((await login(at(10))).restored, false);
});

test("phone verify says restored, and a repeat with the same key says it again", SKIP, async () => {
  const id = await account({ provider: "phone", subject: REVIEW_PHONE, phone: REVIEW_PHONE });
  const unmarked = randomUUID();
  const marked = randomUUID();
  keys.push(unmarked, marked);
  assert.equal((await reviewLogin({ key: unmarked })).restored, false);
  assert.equal((await reviewLogin({ key: unmarked })).restored, false);
  await markForDeletion(id);
  assert.equal((await reviewLogin({ key: marked })).restored, true);
  assert.equal((await reviewLogin({ key: marked, now: at(1) })).restored, true);
  assert.equal(await waits(id), false);
});

test("exchange says restored for a personal and an employer account", SKIP, async () => {
  const subject = "pg-" + randomUUID();
  const personal = await account({ provider: "google", subject });
  await both(personal, () => exchange({ userId: personal, subject, email: `${randomUUID()}@restored.example`, employer: false }));
  const { email, id } = await emailAccount(true);
  await both(id, () => exchange({ userId: id, subject: "pg-" + randomUUID(), email, employer: true }));
});

test("apple native says restored", SKIP, async () => {
  const subject = "pg-" + randomUUID();
  const id = await account({ provider: "apple", subject });
  await both(id, () => appleNative(subject));
});

test("a new account is not restored", SKIP, async () => {
  const phone = `+8210${randomInt(10_000_000, 99_999_999)}`;
  phones.push(phone);
  resetLimits();
  await post("phone/send", { phone });
  assert.equal((await post("phone/verify", { phone, code: sent.get(phone) ?? "" })).restored, false);
  const subject = "pg-" + randomUUID();
  subjects.push(subject);
  const owner = (await emailAccount()).id;
  assert.equal((await exchange({ userId: owner, subject, email: `${randomUUID()}@restored.example`, employer: false })).restored, false);
});

test("a refresh right after a restoring sign-in has no restored key, nor has its repeat", SKIP, async () => {
  const { email, id } = await emailAccount();
  await markForDeletion(id);
  const session = await post("email/login", { email, password: PASSWORD });
  assert.equal(session.restored, true);
  const sentToken = { refreshToken: session.refreshToken ?? "" };
  const first = await post("refresh", sentToken);
  const again = await post("refresh", sentToken);
  assert.notEqual(again.refreshToken, first.refreshToken);
  assert.deepEqual(["restored" in first, "restored" in again], [false, false]);
});

test("the company of a sole admin is taken back with the account", SKIP, async () => {
  const { email, id } = await emailAccount(true);
  const company = randomUUID();
  companies.push(company);
  await rows("INSERT INTO companies (id, name, deletion_requested_at) VALUES ($1,'r',now())", [company]);
  await rows("INSERT INTO company_members (company_id, user_id, role) VALUES ($1,$2,'ADMIN')", [company, id]);
  await markForDeletion(id);
  assert.equal((await post("email/login", { email, password: PASSWORD })).restored, true);
  assert.equal((await rows("SELECT deletion_requested_at FROM companies WHERE id = $1", [company]))[0]?.deletion_requested_at, null);
});
