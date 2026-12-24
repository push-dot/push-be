// Signup burst scoring on a migrated Postgres (BILLING_PG_URL): flags for review, never blocks.
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { ipLimitKey, resetLimits } from "../src/ratelimit.ts";
import { readJson } from "../test-support/recorder.ts";
import { livePg } from './parity/pg.ts';
import type { LivePg } from './parity/pg.ts';

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const env = { APP_ENV: "production", INTERNAL_JOB_TOKEN: "job-secret" };

let pg: LivePg | undefined;
before(async () => { if (URL_) {pg = await livePg(URL_);} });
after(async () => { await pg?.close(); });

const phoneSignup = async (ip: string, now: Date): Promise<string> => {
  const phone = `+8210${String(randomInt(1e8)).padStart(8, "0")}`;
  const id = crypto.randomUUID();
  await pg!.query(
    "INSERT INTO phone_codes (id, phone, code_hash, expires_at, attempts, sent_at) VALUES ($1, $2, $3, $4, 0, $5)",
    [id, phone, await sha256Hex(`${id}:123456`), new Date(now.getTime() + 180_000).toISOString(), now.toISOString()]);
  const res = await handle(new Request("https://core.example/api/v1/auth/phone/verify", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ phone, code: "123456" }),
  }), env, { query: pg!.query, now: () => now });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await readJson<{ data: { user: { id: string } } }>(res);
  return body.data.user.id;
};

const reviewsFor = async (userIds: Array<string>) => {
  const { rows } = await pg!.query(
    "SELECT id, user_id, reason, ip_bucket_hash, email_domain, status, decided_at FROM signup_reviews WHERE user_id = ANY($1::uuid[])",
    [userIds]);
  return rows;
};

const clearBucket = async (bucket: string) => {
  await pg!.query("DELETE FROM rate_limits WHERE bucket LIKE $1", [`signup-risk:${await ipLimitKey(undefined, bucket)}:%`]);
};

const clearRequest = (id: string, token: string | null = "job-secret"): Request =>
  new Request(`https://core.example/api/v1/internal/signup-reviews/${id}/clear`, {
    method: "POST",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
  });

test("four signups from one IPv4 /24 in the window create no review rows", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  await clearBucket("1.2.3");
  const now = new Date();
  const users: Array<string> = [];
  for (let i = 1; i <= 4; i += 1) {users.push(await phoneSignup(`1.2.3.${i}`, now));}
  assert.equal((await reviewsFor(users)).length, 0);
});

test("the fifth signup from the same IPv4 /24 is flagged but still created, with an audit row", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  await clearBucket("1.2.3");
  const now = new Date();
  const users: Array<string> = [];
  for (let i = 1; i <= 4; i += 1) {users.push(await phoneSignup(`1.2.3.${i}`, now));}
  const fifth = await phoneSignup("1.2.3.9", now);
  users.push(fifth);

  const reviews = await reviewsFor(users);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].user_id, fifth);
  assert.equal(reviews[0].reason, "IP_BURST");
  assert.equal(reviews[0].status, "PENDING");
  assert.equal(reviews[0].email_domain, null);
  assert.equal(typeof reviews[0].ip_bucket_hash, "string");
  const user = await pg!.query("SELECT id FROM users WHERE id = $1", [fifth]);
  assert.equal(user.rows.length, 1);
  const audit = await pg!.query(
    "SELECT event_code, actor_user_id, target_id FROM bot_audit_events WHERE event_code = 'signup.review_flagged' AND actor_user_id = $1",
    [fifth]);
  assert.equal(audit.rows.length, 1);
  assert.equal(audit.rows[0].target_id, fifth);
});

test("five different IPv6 /64s and one IPv4 spread 11 minutes apart create no review rows", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  const now = new Date();
  const v6: Array<string> = [];
  for (let i = 1; i <= 5; i += 1) {v6.push(await phoneSignup(`2001:db8:${i}:${i}::1`, now));}
  assert.equal((await reviewsFor(v6)).length, 0);

  const v4: Array<string> = [];
  let at = now.getTime();
  for (let i = 1; i <= 5; i += 1) {
    v4.push(await phoneSignup(`198.51.100.${i}`, new Date(at)));
    at += 11 * 60_000;
  }
  assert.equal((await reviewsFor(v4)).length, 0);
});

test("the internal clear route sets CLEARED, is idempotent, and 404s an unknown id", { skip: URL_ ? false : SKIP }, async () => {
  resetLimits();
  const now = new Date();
  const userId = await phoneSignup("203.0.113.50", now);
  const inserted = await pg!.query(
    "INSERT INTO signup_reviews (user_id, reason, ip_bucket_hash, email_domain) VALUES ($1, 'IP_BURST', 'hash', 'example.com') RETURNING id",
    [userId]);
  const id = String(inserted.rows[0].id);

  const first = await handle(clearRequest(id), env, { query: pg!.query, now: () => now });
  assert.equal(first.status, 200, await first.clone().text());
  assert.deepEqual(await first.json(), { data: { id, status: "CLEARED" } });
  const row = await pg!.query("SELECT status, decided_at FROM signup_reviews WHERE id = $1", [id]);
  assert.equal(row.rows[0].status, "CLEARED");
  assert.ok(row.rows[0].decided_at);

  const second = await handle(clearRequest(id), env, { query: pg!.query, now: () => now });
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { data: { id, status: "CLEARED" } });

  const missing = await handle(clearRequest(crypto.randomUUID()), env, { query: pg!.query, now: () => now });
  assert.equal(missing.status, 404);
  const denied = await handle(clearRequest(id, "wrong"), env, { query: pg!.query, now: () => now });
  assert.equal(denied.status, 401);
});