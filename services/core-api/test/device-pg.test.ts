// The language and the time zone of the push-bot app, on a migrated Postgres (BILLING_PG_URL).
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { enqueueResumeJob } from "../src/ai-jobs.ts";
import type { Row } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv } from "../src/handler.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { TERMS_VERSION } from "../src/terms-versions.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret", TERMS_1_5_PUBLISHED_ON: "2020-01-01" };
const NO_TERMS_15: CoreEnv = { APP_ENV: "production", AI_SHARED_SECRET: "test-secret" };
const AGREE = { age14: true, serviceTerms: true, privacy: true, termsVersion: TERMS_VERSION };
const BOT = { "x-client-app": "push-bot" };

let db: BotsPg | undefined;
const made: Array<string> = [];
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => {
  if (!db) {return;}
  await db.pg.query("DELETE FROM billing_ledger WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM user_settings WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM conversations WHERE user_id = ANY($1::uuid[])", [made]);
  await db.pg.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [made]);
  await db.close();
});

type Sent = { body?: JsonObject; token?: string; env?: CoreEnv; headers?: Record<string, string> };
type Answer = { data?: JsonObject & { accessToken?: string; user?: { id: string } }; error?: { code: string } };

const call = async (method: string, path: string, { body, token, env = ENV, headers: extra = {} }: Sent = {}) => {
  resetLimits();
  const headers = new Headers({
    "content-type": "application/json", "cf-connecting-ip": `10.${randomInt(250)}.${randomInt(250)}.${randomInt(250)}`,
    ...extra,
  });
  if (token) {headers.set("authorization", `Bearer ${token}`);}
  if (method === "POST") {headers.set("idempotency-key", randomUUID());}
  const res = await handle(new Request(`https://core.example/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) }), env, {
    query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(),
  });
  const text = await res.text();
  const json: Answer = text ? JSON.parse(text) : {};
  return { status: res.status, data: json.data, code: json.error?.code };
};

const signIn = async (provider: string, subject: string) => {
  const [code, verifier] = [randomUUID(), "v".repeat(43)];
  await db!.pg.query(
    "INSERT INTO exchange_codes (code, code_challenge, expires_at, created_at, provider, provider_subject, email, email_verified, display_name, account_type) VALUES ($1, $2, now() + interval '1 minute', now(), $3, $4, $5, true, 'phone first', 'PERSONAL')",
    [code, createHash("sha256").update(verifier).digest("base64url"), provider, subject, `${subject}@device.example`]);
  const res = await call("POST", "/auth/exchange", { body: { code, codeVerifier: verifier } });
  assert.ok(res.data?.accessToken && res.data.user, res.code);
  made.push(res.data.user.id);
  return { id: res.data.user.id, token: res.data.accessToken };
};

const stored = async (id: string): Promise<Row> => {
  const rows = (await db!.pg.query("SELECT locale, time_zone, locale_chosen FROM users WHERE id = $1", [id])).rows;
  return rows[0];
};

const viaJson = <T>(value: unknown): T => {
  const out: T = JSON.parse(JSON.stringify(value) ?? "null");
  return out;
};

test("the push-bot app stores its language and time zone, and a chosen language stays", SKIP, async () => {
  const { id, token } = await signIn("google", randomUUID());
  const read = (headers: Record<string, string>) => call("GET", "/me/consents", { token, headers });
  const same = { locale: "ko", time_zone: "Asia/Seoul", locale_chosen: false };

  assert.equal((await read({ ...BOT, "accept-language": "en", "x-time-zone": "America/New_York" })).status, 200);
  assert.deepEqual(await stored(id), { locale: "en", time_zone: "America/New_York", locale_chosen: false });

  assert.equal((await read({ ...BOT, "accept-language": "ko", "x-time-zone": "Asia/Seoul" })).status, 200);
  assert.deepEqual(await stored(id), same);

  assert.equal((await read({ "accept-language": "en" })).status, 200);
  assert.deepEqual(await stored(id), same);

  for (const zone of ["Not/AZone", "+09:00", "A".repeat(200)]) {
    const res = await read({ ...BOT, "accept-language": "ko", "x-time-zone": zone });
    assert.equal(res.status, 200, zone);
    assert.deepEqual(await stored(id), same);
  }

  const agreed = await call("PUT", "/me/consents/terms", { token, body: AGREE });
  assert.equal(agreed.status, 200, agreed.code);
  const patched = await call("PATCH", "/me/settings", { token, headers: { ...BOT, "accept-language": "en" }, body: { locale: "ko" } });
  assert.equal(patched.status, 200, patched.code);
  assert.deepEqual(await stored(id), { locale: "ko", time_zone: "Asia/Seoul", locale_chosen: true });

  assert.equal((await read({ ...BOT, "accept-language": "en", "x-time-zone": "Asia/Seoul" })).status, 200);
  assert.deepEqual(await stored(id), { locale: "ko", time_zone: "Asia/Seoul", locale_chosen: true });
});

test("the time zone is stored only when terms 1.5 cover the account", SKIP, async () => {
  const koreanDay = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
  const today: CoreEnv = { ...NO_TERMS_15, TERMS_1_5_PUBLISHED_ON: koreanDay };
  const headers = { ...BOT, "accept-language": "en", "x-time-zone": "America/New_York" };
  const open = async (version: string, env: CoreEnv) => {
    const { id, token } = await signIn("google", randomUUID());
    await db!.pg.query(
      "INSERT INTO user_consents (user_id, reference_data, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1, false, $2, now(), now(), now())",
      [id, version],
    );
    const res = await call("GET", "/me/consents", { token, env, headers });
    assert.equal(res.status, 200, res.code);
    return stored(id);
  };
  const kept = { locale: "en", time_zone: null, locale_chosen: false };

  assert.deepEqual(await open("1.4", today), kept);
  assert.deepEqual(await open("1.5", today), { locale: "en", time_zone: "America/New_York", locale_chosen: false });
  assert.deepEqual(await open("1.4", NO_TERMS_15), kept);
  assert.deepEqual(await open("1.5", NO_TERMS_15), kept);
});

test("a turn the server starts uses the language the app stored", SKIP, async () => {
  const { id, token } = await signIn("google", randomUUID());
  const seen = await call("GET", "/me/consents", { token, headers: { ...BOT, "accept-language": "en" } });
  assert.equal(seen.status, 200, seen.code);
  assert.equal((await stored(id)).locale, "en");

  const conversationId = randomUUID();
  await db!.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, 'lines')", [conversationId, id]);
  const url = new URL("https://core.example/");
  const jobId = await enqueueResumeJob({
    request: new Request(url),
    env: { ...ENV, QUEUE_BACKEND: "redis" },
    rid: "test",
    url,
    now: new Date(),
    user: {
      id, displayName: "", locale: "en", email: "", provider: "google", plan: "FREE", subscriptionStatus: "NONE",
      stripeCustomerId: null, periodEndsAt: null, createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
    },
    deps: { query: db!.pg.query, transaction: db!.pg.transaction },
  }, { conversationId, userId: id, payload: { system_note: "true" } });
  const [job] = (await db!.pg.query("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [jobId])).rows;
  assert.equal(viaJson<{ lang: string }>(job.payload).lang, "en");
});
