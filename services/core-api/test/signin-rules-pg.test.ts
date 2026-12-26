// Sign-in rules that no other test held, through the whole request path on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { livePg } from "./parity/pg.ts";
import type { LivePg } from "./parity/pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };

let pg: LivePg | undefined;
const made: Array<string> = [];
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => {
  if (!pg) {return;}
  await pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [made]);
  await pg.close();
});

type Sent = { method?: string; body?: Record<string, string>; token?: string; query?: Query; env?: CoreEnv };
type Answer = { data?: { accessToken: string; refreshToken: string; user: { id: string } }; error?: { code: string } };
const call = async (path: string, { method = "POST", body, token, query = pg!.query, env = ENV }: Sent = {}) => {
  resetLimits();
  const headers = new Headers({
    "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`,
  });
  if (token) {headers.set("authorization", `Bearer ${token}`);}
  const res = await handle(new Request(`https://core.example/api/v1/${path}`, { method, headers, body: body && JSON.stringify(body) }), env, {
    query, transaction: pg!.transaction, now: () => new Date(),
  });
  const text = await res.text();
  const json: Answer = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data, code: json.error?.code };
};
const me = async (token: string): Promise<number> => (await call("me/notifications/unread", { method: "GET", token })).status;

const user = async (columns: { phone?: string; employer?: boolean; email?: string } = {}): Promise<string> => {
  const id = randomUUID();
  made.push(id);
  await pg!.query(
    "INSERT INTO users (id, provider, provider_subject, display_name, phone, is_employer, email, email_verified_at) VALUES ($1::uuid, 'test', $1::uuid::text, 'sign-in test', $2, $3, $4::text, CASE WHEN $4::text IS NOT NULL THEN now() END)",
    [id, columns.phone ?? null, columns.employer === true, columns.email ?? null]);
  // Without the agreed terms every signed-in call answers 403 TERMS_REQUIRED.
  await pg!.query("INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now())", [id, TERMS_VERSION]);
  return id;
};
const number = (): string => `+8210${randomInt(10_000_000, 99_999_999)}`;
const signIn = async (phone: string) => {
  const id = randomUUID();
  await pg!.query(
    "INSERT INTO phone_codes (id, phone, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, now() + interval '3 minutes', 0, now())",
    [id, phone, await sha256Hex(`${id}:123456`)]);
  const res = await call("auth/phone/verify", { body: { phone, code: "123456" } });
  assert.ok(res.data, res.code);
  made.push(res.data.user.id);
  return res.data;
};
const session = async () => {
  const phone = number();
  const id = await user({ phone });
  return { id, ...await signIn(phone) };
};
const refresh = (token: string, query?: Query) => call("auth/refresh", { body: { refreshToken: token }, query });

test("sign-out ends the refresh token and the access token", SKIP, async () => {
  const one = await session();
  assert.equal(await me(one.accessToken), 200);
  assert.equal((await call("auth/logout", { body: { refreshToken: one.refreshToken } })).status, 204);
  assert.equal(await me(one.accessToken), 401);
  const again = await refresh(one.refreshToken);
  assert.deepEqual([again.status, again.code], [401, "REFRESH_REVOKED"]);
});

test("a refresh ends the access token it replaces", SKIP, async () => {
  const one = await session();
  const next = await refresh(one.refreshToken);
  assert.equal(await me(one.accessToken), 401);
  assert.equal(await me(next.data!.accessToken), 200);
});

test("two refreshes of one token at the same moment leave one session", SKIP, async () => {
  const one = await session();
  // Both read the token before either spends it.
  let arrived = 0;
  const gate = { open: (): void => {} };
  const opened = new Promise<void>((resolve) => { gate.open = resolve; });
  const together: Query = async (sql, params) => {
    const rows = await pg!.query(sql, params);
    if (sql.startsWith("SELECT id, user_id, expires_at, revoked_at")) {
      arrived += 1;
      if (arrived === 2) {gate.open();}
      await opened;
    }
    return rows;
  };
  const both = await Promise.all([refresh(one.refreshToken, together), refresh(one.refreshToken, together)]);
  assert.deepEqual(both.map((res) => res.status), [200, 200]);
  const access = await Promise.all(both.map((res) => me(res.data!.accessToken)));
  assert.equal(access.filter((status) => status === 200).length, 1);
});

test("a password reset ends the access tokens signed in before it", SKIP, async () => {
  const one = await session();
  const token = randomUUID();
  await pg!.query(
    "INSERT INTO email_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1, $2, 'RESET', $3, now() + interval '1 hour')",
    [randomUUID(), one.id, await sha256Hex(token)]);
  assert.equal((await call("auth/email/password-reset/confirm", { body: { token, password: "[REDACTED-SECRET-2dddd3e7]" } })).status, 204);
  assert.equal(await me(one.accessToken), 401);
});

test("the development token opens no account outside development", SKIP, async () => {
  const env: CoreEnv = { ...ENV, DEV_AUTH_TOKEN: "[REDACTED-SECRET-60ca82c1]", DEV_USER_ID: await user() };
  assert.equal((await call("me/notifications/unread", { method: "GET", token: env.DEV_AUTH_TOKEN, env })).status, 401);
});

test("signing in by phone takes back a deletion that was asked for", SKIP, async () => {
  const phone = number();
  const id = await user({ phone });
  await pg!.query("UPDATE users SET deletion_requested_at = now() WHERE id = $1", [id]);
  assert.equal((await signIn(phone)).user.id, id);
  const row = await pg!.query("SELECT deletion_requested_at FROM users WHERE id = $1", [id]);
  assert.equal(row.rows[0].deletion_requested_at, null);
});

test("a phone sign-in never enters the employer account that holds the number", SKIP, async () => {
  const phone = number();
  const employer = await user({ phone, employer: true });
  assert.notEqual((await signIn(phone)).user.id, employer);
});

test("a personal social sign-in never enters an employer account", SKIP, async () => {
  const employer = await user({ employer: true });
  const [subject, code, verifier] = [randomUUID(), randomUUID(), "v".repeat(43)];
  await pg!.query("INSERT INTO user_identities (user_id, provider, provider_subject, created_at) VALUES ($1, 'google', $2, now())", [employer, subject]);
  await pg!.query(
    "INSERT INTO exchange_codes (code, code_challenge, expires_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1, $2, now() + interval '1 minute', now(), 'google', $3, $4, true, 'a', 'PERSONAL')",
    [code, createHash("sha256").update(verifier).digest("base64url"), subject, `${subject}@signin.example`]);
  const res = await call("auth/exchange", { body: { code, codeVerifier: verifier } });
  assert.deepEqual([res.status, res.code], [409, "EMAIL_TAKEN"]);
});
