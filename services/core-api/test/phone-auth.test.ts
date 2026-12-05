import assert from "node:assert/strict";
import { test } from "node:test";

import { pkceChallenge } from "../src/crypto.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { sha256Hex } from "../src/http.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { createSmsSender } from "../src/sms/sender.ts";

const jsonOf = async <T>(res: Response): Promise<T> => {
  const value: T = await res.json();
  return value;
};

const NOW = new Date("2026-10-21T00:00:00.000Z");
const PHONE = "+821012345678";
const DEV = "dev-token";
const OAUTH = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";

type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];
type Param = Row[string];

const param = (value: unknown): Param =>
  (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null || value instanceof Date ? value : null);
type Err = { error: { code: string; message: string; details: { field?: string; retryAfterSec?: number; existingProviders?: Array<string>; attemptsLeft?: number; reason?: string; maxAttempts?: number; provider?: string } | null } };
type Session = { data: { created?: boolean; linked?: boolean; provider?: string; accessToken?: string; user: { id: string; accountType: string } } };
type Sent = { phone: string; code: string };

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  ...extra,
});

const post = (path: string, body: unknown, headers?: HeadersInit): Request => {
  const merged = new Headers({ "content-type": "application/json" });
  for (const [name, value] of new Headers(headers)) {merged.set(name, value);}
  return new Request("https://core.example" + path, {
    method: "POST",
    headers: merged,
    body: JSON.stringify(body),
  });
};

const userRow = (extra: Row) => ({
  display_name: "Ada",
  locale: "ko",
  created_at: NOW.toISOString(),
  email: null,
  is_employer: false,
  plan: "FREE",
  subscription_status: "NONE",
  phone: null,
  provider: "phone",
  provider_subject: "",
  ...extra,
});

const createDb = () => {
  const users: Array<Row> = [];
  const codes: Array<Row> = [];
  const identities: Array<Row> = [];
  const exchange: Array<Row> = [];
  const sessions: Array<Row> = [];
  let now = NOW;

  const query: Deps["query"] = async (sql, rawParams = []) => {
    const params = rawParams.map(param);
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("deletion_requested_at")) {return { rows: [], rowCount: 1 };}
    if (sql.startsWith("SELECT sent_at FROM phone_codes")) {
      const rows = codes.filter((row) => row.phone === params[0]).sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
      return { rows: rows[0] ? [{ sent_at: rows[0].sent_at }] : [], rowCount: rows[0] ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE phone_codes SET consumed_at") && sql.includes("WHERE phone")) {
      for (const row of codes) {if (row.phone === params[0] && (row.consumed_at === null || row.consumed_at === undefined)) {row.consumed_at = params[1];}}
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("INSERT INTO phone_codes")) {
      codes.push({
        id: params[0], phone: params[1], code_hash: params[2], expires_at: params[3],
        attempts: 0, sent_at: params[4], consumed_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT id, code_hash")) {
      const open = codes.filter((row) => row.phone === params[0] && (row.consumed_at === null || row.consumed_at === undefined))
        .sort((a, b) => String(b.sent_at).localeCompare(String(a.sent_at)));
      return { rows: open[0] ? [open[0]] : [], rowCount: open[0] ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE phone_codes SET attempts")) {
      const row = codes.find((item) => item.id === params[0] && Number(item.attempts) < Number(params[1]) && (item.consumed_at === null || item.consumed_at === undefined));
      if (row) {row.attempts = Number(row.attempts) + 1;}
      return { rows: row ? [{ attempts: row.attempts }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE phone_codes SET consumed_at") && sql.includes("WHERE id")) {
      const row = codes.find((item) => item.id === params[0] && (item.consumed_at === null || item.consumed_at === undefined));
      if (row) {row.consumed_at = params[1];}
      return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("DELETE FROM phone_codes")) {
      const at = codes.findIndex((item) => item.id === params[0]);
      if (at >= 0) {codes.splice(at, 1);}
      return { rows: [], rowCount: at >= 0 ? 1 : 0 };
    }
    if (sql.startsWith("SELECT id FROM users WHERE phone") || sql.startsWith("SELECT id, provider FROM users WHERE phone")) {
      const row = users.find((item) => item.phone === params[0] && item.is_employer === false);
      return { rows: row ? [{ id: row.id, provider: row.provider }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO users")) {
      const social = !sql.includes("'phone'");
      const phone = social ? params[6] : params[1];
      const email = social ? params[4] : null;
      const provider = social ? params[1] : "phone";
      const subject = social ? params[2] : params[1];
      const clash = (users.some((item) => item.phone === phone && item.is_employer === false))
        || users.some((item) => item.provider === provider && item.provider_subject === subject)
        || ((email !== null && email !== undefined) && email !== "" && users.some((item) => String(item.email ?? "").toLowerCase() === String(email).toLowerCase()));
      if (clash) {
        const err = new Error("duplicate key value violates unique constraint");
        Object.assign(err, { code: "23505" });
        throw err;
      }
      users.push(social
        ? userRow({
          id: params[0], provider: params[1], provider_subject: params[2], created_at: params[3],
          email: params[4], email_verified_at: params[5], phone: params[6], display_name: "user",
        })
        : userRow({
          id: params[0], provider: "phone", provider_subject: params[1], phone: params[1], created_at: params[2], display_name: "user",
        }));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE users SET phone")) {
      const row = users.find((item) => item.id === params[0] && item.is_employer === false);
      if (!row) {return { rows: [], rowCount: 0 };}
      if (users.some((item) => item.phone === params[1] && item.id !== row.id && item.is_employer === false)) {
        const err = new Error("duplicate key value violates unique constraint");
        Object.assign(err, { code: "23505" });
        throw err;
      }
      row.phone = params[1];
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT id, provider, provider_subject")) {
      const row = users.find((item) => item.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("SELECT provider FROM user_identities")) {
      const rows = identities.filter((item) => item.user_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (sql.startsWith("UPDATE users SET provider =")) {
      const row = users.find((item) => item.id === params[0] && item.provider === "phone");
      if (!row) {return { rows: [], rowCount: 0 };}
      if (users.some((item) => item.id !== row.id && item.provider === params[1] && item.provider_subject === params[2])) {
        const err = new Error("duplicate key value violates unique constraint");
        Object.assign(err, { code: "23505" });
        throw err;
      }
      row.provider = params[1];
      row.provider_subject = params[2];
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT user_id FROM user_identities")) {
      const row = identities.find((item) => item.provider === params[0] && item.provider_subject === params[1]);
      return { rows: row ? [{ user_id: row.user_id }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("FROM user_identities i")) {
      const row = identities.find((item) => item.provider === params[0] && item.provider_subject === params[1]);
      const user = row && users.find((item) => item.id === row.user_id);
      return { rows: user ? [{ id: user.id, is_employer: user.is_employer }] : [], rowCount: user ? 1 : 0 };
    }
    if (sql.startsWith("INSERT INTO user_identities")) {
      if (identities.some((item) => item.provider === params[1] && item.provider_subject === params[2])) {return { rows: [], rowCount: 0 };}
      identities.push({ user_id: params[0], provider: params[1], provider_subject: params[2] });
      return { rows: [{ user_id: params[0] }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE user_identities SET user_id")) {
      const row = identities.find((item) => item.provider === params[1] && item.provider_subject === params[2] && item.user_id === params[3]);
      if (row) {row.user_id = params[0];}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE users SET provider_subject")) {
      const row = users.find((item) => item.id === params[0] && item.provider_subject === params[2]);
      if (row) {row.provider_subject = params[1];}
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("FROM exchange_codes WHERE code")) {
      const row = exchange.find((item) => item.code === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE exchange_codes")) {
      const row = exchange.find((item) => item.code === params[0] && (item.used_at === null || item.used_at === undefined));
      if (!row) {return { rows: [], rowCount: 0 };}
      row.used_at = params[1];
      return { rows: [{ code: row.code }], rowCount: 1 };
    }
    if (sql.includes("lower(email)")) {
      const row = users.find((item) => String(item.email ?? "").toLowerCase() === String(params[0]).toLowerCase());
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("provider_subject") && sql.includes("FROM users WHERE provider")) {
      const row = users.find((item) => item.provider === params[0] && item.provider_subject === params[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("INSERT INTO refresh_tokens")) {
      sessions.push({ user_id: params[1] });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("company_members") || sql.includes("FROM users WHERE id")) {
      const row = users.find((item) => item.id === params[0]);
      return { rows: row ? [{ ...row, company_id: null, company_role: null }] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  return { query, users, codes, identities, exchange, sessions, get now() { return now; }, set now(value: Date) { now = value; } };
};

const deps = (db: ReturnType<typeof createDb>, sent: Array<Sent>): Deps => ({
  query: db.query,
  now: () => db.now,
  sms: { send: async (phone, code) => { sent.push({ phone, code }); } },
});

const send = async (db: ReturnType<typeof createDb>, sent: Array<Sent>, phone = PHONE, headers?: HeadersInit) => {
  resetLimits();
  return handle(post("/api/v1/auth/phone/send", { phone }, headers), env(), deps(db, sent));
};

const verify = async (
  db: ReturnType<typeof createDb>,
  sent: Array<Sent>,
  code: string,
  phone = PHONE,
  extra: Record<string, string | undefined> = {},
) => {
  resetLimits();
  return handle(post("/api/v1/auth/phone/verify", { phone, code, ...extra }), env(), deps(db, sent));
};

test("send stores a hash, enforces cooldown, and refuses a bad phone", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  const bad = await send(db, sent, "01012345678");
  assert.equal(bad.status, 400);
  assert.equal((await jsonOf<Err>(bad)).error.details?.field, "phone");
  assert.equal(sent.length, 0);

  const first = await send(db, sent);
  assert.equal(first.status, 202);
  const body = await jsonOf<{ data: { cooldownSeconds: number; expiresAt: string } }>(first);
  assert.equal(body.data.cooldownSeconds, 168);
  assert.equal(body.data.expiresAt, "2026-10-21T00:03:00Z");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phone, PHONE);
  assert.match(sent[0].code, /^\d{6}$/);
  const stored = db.codes[0];
  assert.equal(stored.code_hash, await sha256Hex(`${stored.id}:${sent[0].code}`));
  assert.notEqual(stored.code_hash, sent[0].code);

  const again = await send(db, sent);
  assert.equal(again.status, 429);
  assert.equal((await jsonOf<Err>(again)).error.details?.retryAfterSec, 168);
  assert.equal(sent.length, 1);
});

test("verify rejects a wrong code, an expired code, and too many attempts", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  await send(db, sent);
  const wrong = sent[0].code === "000000" ? "000001" : "000000";
  const invalid = await verify(db, sent, wrong);
  assert.equal(invalid.status, 400);
  const wrongBody = await jsonOf<Err>(invalid);
  assert.equal(wrongBody.error.code, "PHONE_CODE_INVALID");
  assert.deepEqual(wrongBody.error.details, { attemptsLeft: 4 });
  assert.equal(db.codes[0].attempts, 1);
  assert.equal(db.users.length, 0);

  db.codes[0].expires_at = "2026-10-20T00:00:00.000Z";
  const expired = await verify(db, sent, sent[0].code);
  assert.equal(expired.status, 400);
  assert.equal((await jsonOf<Err>(expired)).error.code, "PHONE_CODE_EXPIRED");

  db.codes[0].expires_at = "2026-10-21T00:03:00.000Z";
  db.codes[0].consumed_at = null;
  db.codes[0].attempts = 5;
  const limited = await verify(db, sent, wrong);
  assert.equal(limited.status, 429);
  const limitedBody = await jsonOf<Err>(limited);
  assert.equal(limitedBody.error.code, "RATE_LIMITED");
  assert.deepEqual(limitedBody.error.details, { reason: "TOO_MANY_ATTEMPTS", maxAttempts: 5 });
});

test("the last wrong try reports no attempts left", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  await send(db, sent);
  db.codes[0].attempts = 4;
  const wrong = sent[0].code === "000000" ? "000001" : "000000";
  const res = await verify(db, sent, wrong);
  assert.equal(res.status, 400);
  assert.deepEqual((await jsonOf<Err>(res)).error.details, { attemptsLeft: 0 });
});

test("PHONE_TAKEN on a phone identity held elsewhere reports conflict PHONE, and send reveals nothing", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  db.users.push(userRow({ id: OWNER, provider: "google", provider_subject: "gsub", phone: PHONE }));
  db.identities.push({ user_id: OAUTH, provider: "phone", provider_subject: PHONE });
  const sentRes = await send(db, sent);
  assert.equal(sentRes.status, 202);
  const taken = await verify(db, sent, sent[0].code);
  assert.equal(taken.status, 409);
  const body = await jsonOf<Err>(taken);
  assert.equal(body.error.code, "PHONE_TAKEN");
  assert.deepEqual(body.error.details, { conflict: "PHONE", provider: "phone" });
});

test("verify creates a personal account once, then logs into it", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  await send(db, sent);
  const created = await verify(db, sent, sent[0].code);
  assert.equal(created.status, 200);
  const first = await jsonOf<Session>(created);
  assert.equal(first.data.created, true);
  assert.equal(first.data.user.accountType, "PERSONAL");
  assert.equal(db.users.length, 1);
  assert.equal(db.users[0].phone, PHONE);
  assert.equal(db.users[0].provider, "phone");
  assert.equal(db.users[0].id, first.data.user.id);
  assert.equal(db.identities.some((row) => row.provider === "phone" && row.provider_subject === PHONE), true);
  assert.ok(first.data.accessToken);

  db.now = new Date(NOW.getTime() + 169_000);
  await send(db, sent);
  const again = await verify(db, sent, sent[1].code);
  assert.equal(again.status, 200);
  const second = await jsonOf<Session>(again);
  assert.equal(second.data.created, false);
  assert.equal(second.data.user.id, first.data.user.id);
  assert.equal(db.users.length, 1);
});

test("a phone that already has a social identity signs in to that account and ignores a pendingToken", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  db.users.push(userRow({ id: OWNER, provider: "google", provider_subject: "gsub", phone: PHONE }));
  db.identities.push({ user_id: OWNER, provider: "google", provider_subject: "gsub" }, { user_id: OWNER, provider: "phone", provider_subject: PHONE });
  await send(db, sent);
  const other = await verify(db, sent, sent[0].code, PHONE, { pendingToken: "from-an-older-app" });
  assert.equal(other.status, 200);
  const first = await jsonOf<Session>(other);
  assert.equal(first.data.user.id, OWNER);
  assert.equal(first.data.created, false);
  assert.equal(first.data.linked, undefined);
  assert.equal(db.users.length, 1);
  assert.equal(db.identities.length, 2);
});

test("an employer session cannot send a phone code", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  db.users.push(userRow({ id: OAUTH, provider: "email", provider_subject: "a@push.app", is_employer: true, email: "a@push.app" }));
  resetLimits();
  const res = await handle(
    post("/api/v1/auth/phone/send", { phone: PHONE }, { authorization: `Bearer ${DEV}` }),
    env({ APP_ENV: "development", DEV_AUTH_TOKEN: DEV, DEV_USER_ID: OAUTH }),
    deps(db, sent),
  );
  assert.equal(res.status, 403);
  assert.equal((await jsonOf<Err>(res)).error.code, "FORBIDDEN");
  assert.equal(sent.length, 0);
  assert.equal(db.codes.length, 0);
});

test("production log mode does not print the code and send returns 503", async () => {
  const lines: Array<string> = [];
  const orig = console.info;
  console.info = (...args: Array<unknown>) => { lines.push(args.map(String).join(" ")); };
  try {
    await createSmsSender({ APP_ENV: "development", PHONE_SMS_MODE: "log" }).send(PHONE, "123456");
    assert.equal(lines.some((line) => line.includes("123456")), true);
    lines.length = 0;
    await assert.rejects(createSmsSender({ APP_ENV: "production", PHONE_SMS_MODE: "log" }).send(PHONE, "654321"));
    assert.equal(lines.some((line) => line.includes("654321")), false);
  } finally {
    console.info = orig;
  }
  const db = createDb();
  resetLimits();
  const res = await handle(post("/api/v1/auth/phone/send", { phone: PHONE }), env({ APP_ENV: "production", PHONE_SMS_MODE: "log" }), {
    query: db.query,
    now: () => db.now,
  });
  assert.equal(res.status, 503);
  assert.equal((await jsonOf<Err>(res)).error.code, "NOT_CONFIGURED");
  assert.equal(db.codes.length, 0);
});

test("oauth exchange prefers the phone account linked to that provider", async () => {
  const verifier = "verifier-verifier-verifier-verifier-verifier";
  const db = createDb();
  db.users.push(userRow({ id: OWNER, provider: "phone", provider_subject: PHONE, phone: PHONE, display_name: "Bea" }), userRow({ id: OAUTH, provider: "email", provider_subject: "ada@push.app", email: "ada@push.app", is_employer: true, display_name: "Employer" }));
  db.identities.push({ user_id: OWNER, provider: "google", provider_subject: "gsub" });
  db.exchange.push({
    code: "ex1",
    user_id: null,
    code_challenge: await pkceChallenge(verifier),
    expires_at: "2099-01-01T00:00:00.000Z",
    used_at: null,
    provider: "google",
    provider_subject: "gsub",
    email: "ada@push.app",
    email_verified: true,
    display_name: "Ada",
    account_type: "PERSONAL",
  });
  resetLimits();
  const res = await handle(post("/api/v1/auth/exchange", { code: "ex1", codeVerifier: verifier }), env(), {
    query: db.query,
    now: () => db.now,
  });
  assert.equal(res.status, 200);
  const body = await jsonOf<Session>(res);
  assert.equal(body.data.user.id, OWNER);
  assert.equal(db.users.length, 2);
});

/** Counts rate_limits rows the way the CONSUME upsert does, so the SMS caps can be reached. */
const countingLimits = (db: ReturnType<typeof createDb>): Deps["query"] => {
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

const sendFrom = (query: Deps["query"], db: ReturnType<typeof createDb>, sent: Array<Sent>, phone: string, ip: string, extra: Partial<CoreEnv> = {}) => {
  resetLimits();
  return handle(post("/api/v1/auth/phone/send", { phone }, { "cf-connecting-ip": ip }), env(extra), { ...deps(db, sent), query });
};

const phoneN = (n: number): string => `+8210${String(10_000_000 + n)}`;

test("send stops one IP at its daily cap and lets another IP through", async () => {
  const db = createDb();
  db.now = new Date(NOW.getTime() + 5_400_000);
  const sent: Array<Sent> = [];
  const query = countingLimits(db);
  for (let n = 0; n < 3; n += 1) {
    assert.equal((await sendFrom(query, db, sent, phoneN(n), "198.51.100.1", { PHONE_SEND_IPV4_DAILY: "3" })).status, 202);
  }
  const capped = await sendFrom(query, db, sent, phoneN(3), "198.51.100.1", { PHONE_SEND_IPV4_DAILY: "3" });
  assert.equal(capped.status, 429);
  const body = await jsonOf<Err>(capped);
  assert.equal(body.error.code, "RATE_LIMITED");
  // 01:30 UTC: the daily window ends at midnight, 22.5 hours away.
  assert.equal(body.error.details?.retryAfterSec, 81_000);
  assert.equal(sent.length, 3);
  assert.equal((await sendFrom(query, db, sent, phoneN(4), "198.51.100.2", { PHONE_SEND_IPV4_DAILY: "3" })).status, 202);
});

test("an IPv6 client is capped by its /64, not by each address in it", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  const query = countingLimits(db);
  const capped = { PHONE_SEND_IP_DAILY: "2" };
  assert.equal((await sendFrom(query, db, sent, phoneN(0), "2001:db8:1:2::1", capped)).status, 202);
  assert.equal((await sendFrom(query, db, sent, phoneN(1), "2001:0db8:0001:0002:ffff::9", capped)).status, 202);
  assert.equal((await sendFrom(query, db, sent, phoneN(2), "2001:db8:1:2:abcd::5", capped)).status, 429);
  assert.equal((await sendFrom(query, db, sent, phoneN(3), "2001:db8:1:3::1", capped)).status, 202);
});

test("by default an IPv4 address behind carrier NAT gets 200 sends a day and an IPv6 /64 gets 20", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  const query = countingLimits(db);
  for (let n = 0; n < 20; n += 1) {
    assert.equal((await sendFrom(query, db, sent, phoneN(n), `2001:db8:1:2::${n + 1}`)).status, 202);
  }
  assert.equal((await sendFrom(query, db, sent, phoneN(20), "2001:db8:1:2::99")).status, 429);
  for (let n = 0; n < 200; n += 1) {
    // A minute apart, so the per-minute request limit never trips before the daily SMS cap.
    db.now = new Date(NOW.getTime() + n * 60_000);
    assert.equal((await sendFrom(query, db, sent, phoneN(100 + n), "198.51.100.7")).status, 202);
  }
  assert.equal((await sendFrom(query, db, sent, phoneN(400), "198.51.100.7")).status, 429);
});

test("past the global hourly count send still texts and raises one cost alarm per hour", async () => {
  const db = createDb();
  db.now = new Date(NOW.getTime() + 7 * 3_600_000);
  const sent: Array<Sent> = [];
  const query = countingLimits(db);
  const errors: Array<string> = [];
  const orig = console.error;
  console.error = (...args: Array<unknown>) => { errors.push(args.map(String).join(" ")); };
  try {
    for (let n = 0; n < 4; n += 1) {
      assert.equal((await sendFrom(query, db, sent, phoneN(n), `198.51.100.${n}`, { PHONE_SEND_GLOBAL_HOURLY: "2" })).status, 202);
    }
  } finally {
    console.error = orig;
  }
  assert.equal(sent.length, 4);
  assert.equal(errors.length, 1);
  assert.equal(errors.some((line) => sent.some((item) => line.includes(item.phone) || line.includes(item.code))), false);
});

test("send without SMS answers 503 before it spends any cap", async () => {
  const db = createDb();
  const buckets: Array<string> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("rate_limits") && String(params[0]).startsWith("phone-send")) {buckets.push(String(params[0]));}
    return db.query(sql, params);
  };
  resetLimits();
  const res = await handle(post("/api/v1/auth/phone/send", { phone: PHONE }), env(), { query, now: () => db.now });
  assert.equal(res.status, 503);
  assert.deepEqual(buckets, []);
});

test("a stale phone login on another account answers PHONE_TAKEN, not a server error", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  // A phone-only account that later moved to another number still has PHONE as its users.provider_subject.
  db.users.push(userRow({ id: OWNER, provider: "phone", provider_subject: PHONE, phone: "+821099999999" }));
  await send(db, sent);
  const res = await verify(db, sent, sent[0].code);
  assert.equal(res.status, 409);
  assert.deepEqual((await jsonOf<Err>(res)).error.details, { conflict: "PHONE", provider: "phone" });
});

/** The contact-phone statements the shared fake does not know: release, drop login, and the document copy. */
const contactDb = (db: ReturnType<typeof createDb>, copies: Array<string>): Deps["query"] => async (sql, params = []) => {
  if (sql.includes("idempotency_keys")) {return sql.includes("INSERT") ? { rows: [{ id: crypto.randomUUID() }], rowCount: 1 } : { rows: [], rowCount: 0 };}
  if (sql.startsWith("UPDATE users SET phone = NULL")) {
    const row = db.users.find((item) => item.id === params[0] && item.phone === params[1]);
    if (row) {row.phone = null;}
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith("DELETE FROM user_identities")) {
    const other = sql.includes("<>");
    const drop = db.identities.filter((item) => item.user_id === params[0] && item.provider === "phone" && (item.provider_subject === params[1]) !== other);
    for (const row of drop) {db.identities.splice(db.identities.indexOf(row), 1);}
    return { rows: [], rowCount: drop.length };
  }
  if (sql.startsWith("UPDATE users SET deletion_requested_at = $2")) {
    const row = db.users.find((item) => item.id === params[0]);
    if (row) {row.deletion_requested_at = String(params[1]);}
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith("UPDATE users SET deletion_requested_at = NULL")) {
    const row = db.users.find((item) => item.id === params[0]);
    if (row) {row.deletion_requested_at = null;}
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  if (sql.startsWith("WITH d AS")) {
    if (copies.includes("fail")) {throw new Error("copy failed");}
    copies.push(String(params[0]));
    return { rows: [{ documents: 2, files: 1 }], rowCount: 1 };
  }
  return db.query(sql, params);
};

/** One transaction at a time, as row locks would order them, and a throw restores the rows it changed. */
const fakeTransaction = (db: ReturnType<typeof createDb>): NonNullable<Deps["transaction"]> => {
  let tail: Promise<unknown> = Promise.resolve();
  return (work) => {
    const run = tail.then(async () => {
      const saved = [db.users, db.codes, db.identities].map((rows) => structuredClone(rows));
      try {
        return await work(db.query);
      } catch (error) {
        [db.users, db.codes, db.identities].forEach((rows, i) => rows.splice(0, rows.length, ...saved[i]));
        throw error;
      }
    });
    tail = run.catch(() => undefined);
    return run;
  };
};

const contactPhone = (db: ReturnType<typeof createDb>, sent: Array<Sent>, copies: Array<string>, body: { phone: string; code?: string; moveDocuments?: boolean }, extra: { env?: Partial<CoreEnv>; deps?: Partial<Deps> } = {}) => {
  resetLimits();
  const query = contactDb(db, copies);
  return handle(
    post("/api/v1/me/contact/phone", body, { authorization: `Bearer ${DEV}`, "idempotency-key": crypto.randomUUID() }),
    env({ APP_ENV: "development", DEV_AUTH_TOKEN: DEV, DEV_USER_ID: OAUTH, ...extra.env }),
    { ...deps(db, sent), query, transaction: fakeTransaction({ ...db, query }), ...extra.deps },
  );
};

type Moved = { data: { phone: string; moved: { documents: number; files: number } } };

const takenPhone = async (ownerProvider: string) => {
  const db = createDb();
  const sent: Array<Sent> = [];
  db.users.push(
    userRow({ id: OAUTH, provider: "google", provider_subject: "me" }),
    userRow({ id: OWNER, provider: ownerProvider, provider_subject: ownerProvider === "phone" ? PHONE : "osub", phone: PHONE }),
  );
  db.identities.push({ user_id: OWNER, provider: "phone", provider_subject: PHONE });
  await send(db, sent);
  return { db, sent };
};

test("a contact phone held by a phone-only account copies its documents with the number", async () => {
  const { db, sent } = await takenPhone("phone");
  const copies: Array<string> = [];
  const conflict = await contactPhone(db, sent, copies, { phone: PHONE, code: sent[0].code });
  assert.equal(conflict.status, 409);
  assert.deepEqual((await jsonOf<Err>(conflict)).error.details, { conflict: "PHONE", provider: "phone", canMoveDocuments: true });

  const moved = await contactPhone(db, sent, copies, { phone: PHONE, code: sent[0].code, moveDocuments: true });
  assert.equal(moved.status, 200);
  assert.deepEqual((await jsonOf<Moved>(moved)).data, { phone: PHONE, moved: { documents: 2, files: 1 } });
  assert.deepEqual(copies, [OWNER]);
  assert.equal(db.users.find((row) => row.id === OWNER)?.phone, null);
  assert.equal(db.users.find((row) => row.id === OAUTH)?.phone, PHONE);
  // The emptied phone-only account has no login left, so it is scheduled for purge like DELETE /me.
  assert.equal(db.users.find((row) => row.id === OWNER)?.deletion_requested_at, NOW.toISOString());
});

test("a move that fails inside its transaction leaves the other account undeleted and its number in place", async () => {
  const { db, sent } = await takenPhone("phone");
  const copies: Array<string> = ["fail"];
  const failed = await contactPhone(db, sent, copies, { phone: PHONE, code: sent[0].code, moveDocuments: true });
  assert.equal(failed.status, 500);
  assert.equal(db.users.find((row) => row.id === OWNER)?.deletion_requested_at ?? null, null);
  assert.equal(db.users.find((row) => row.id === OWNER)?.phone, PHONE);
  assert.equal(db.codes[0].consumed_at, null);
});

test("a double submit of the move moves once and the loser does not clear the winner's deletion mark", async () => {
  const { db, sent } = await takenPhone("phone");
  const copies: Array<string> = [];
  const body = { phone: PHONE, code: sent[0].code, moveDocuments: true };
  // Both requests pass the code check before either transaction starts, as two quick taps would.
  const query = contactDb(db, copies);
  const serial = fakeTransaction({ ...db, query });
  let arrived = 0;
  let release: (() => void) | undefined;
  const both = new Promise<void>((resolve) => { release = resolve; });
  const transaction: NonNullable<Deps["transaction"]> = async (work) => {
    arrived += 1;
    if (arrived === 2) {release?.();}
    await both;
    return serial(work);
  };
  const answers = await Promise.all([1, 2].map(() => contactPhone(db, sent, copies, body, { deps: { query, transaction } })));
  assert.deepEqual(answers.map((res) => res.status).sort((a, b) => a - b), [200, 400]);
  assert.deepEqual(copies, [OWNER]);
  assert.equal(db.users.find((row) => row.id === OWNER)?.deletion_requested_at, NOW.toISOString());
  assert.equal(db.users.find((row) => row.id === OAUTH)?.phone, PHONE);
});

test("a Stripe cancel that fails after the move keeps the move and raises a billing alert", async () => {
  const { db, sent } = await takenPhone("phone");
  const owner = db.users.find((row) => row.id === OWNER);
  if (owner) {owner.stripe_customer_id = "cus_merged";}
  const alerts: Array<Array<unknown>> = [];
  const base = contactDb(db, []);
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO billing_alerts")) {alerts.push(params);}
    return base(sql, params);
  };
  const stripeCalls: Array<string> = [];
  const failingStripe: typeof fetch = async (input) => {
    stripeCalls.push(String(input));
    return new Response("{}", { status: 500 });
  };
  const orig = console.error;
  console.error = () => undefined;
  let moved: Response;
  try {
    moved = await contactPhone(db, sent, [], { phone: PHONE, code: sent[0].code, moveDocuments: true },
      { env: { STRIPE_SECRET_KEY: "sk_test_x" }, deps: { query, transaction: fakeTransaction({ ...db, query }), fetch: failingStripe } });
  } finally {
    console.error = orig;
  }
  assert.equal(moved.status, 200);
  assert.equal(stripeCalls.some((url) => url.includes("customer=cus_merged")), true);
  assert.equal(db.users.find((row) => row.id === OAUTH)?.phone, PHONE);
  assert.equal(db.users.find((row) => row.id === OWNER)?.deletion_requested_at, NOW.toISOString());
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0].slice(1, 4), [null, "CANCEL_FAILED", `merge:${OWNER}`]);
});

test("a contact phone held by an account with another login moves only the number", async () => {
  const { db, sent } = await takenPhone("google");
  const copies: Array<string> = [];
  const conflict = await contactPhone(db, sent, copies, { phone: PHONE, code: sent[0].code });
  assert.equal(conflict.status, 409);
  assert.deepEqual((await jsonOf<Err>(conflict)).error.details, { conflict: "PHONE", provider: "phone", canMoveDocuments: false });

  const moved = await contactPhone(db, sent, copies, { phone: PHONE, code: sent[0].code, moveDocuments: true });
  assert.equal(moved.status, 200);
  assert.deepEqual((await jsonOf<Moved>(moved)).data, { phone: PHONE, moved: { documents: 0, files: 0 } });
  assert.deepEqual(copies, []);
  assert.equal(db.users.find((row) => row.id === OWNER)?.phone, null);
  assert.equal(db.users.find((row) => row.id === OAUTH)?.phone, PHONE);
  assert.deepEqual(db.identities.filter((row) => row.provider === "phone").map((row) => row.user_id), [OAUTH]);
  assert.equal(db.users.find((row) => row.id === OWNER)?.deletion_requested_at, undefined);
});

test("changing the contact phone drops the old phone login, so the old number is free again", async () => {
  const db = createDb();
  const sent: Array<Sent> = [];
  const OLD = "+821011112222";
  db.users.push(userRow({ id: OAUTH, provider: "google", provider_subject: "me", phone: OLD }));
  db.identities.push({ user_id: OAUTH, provider: "phone", provider_subject: OLD });
  await send(db, sent);
  const res = await contactPhone(db, sent, [], { phone: PHONE, code: sent[0].code });
  assert.equal(res.status, 200);
  assert.deepEqual(db.identities.filter((row) => row.provider === "phone").map((row) => row.provider_subject), [PHONE]);
});

test("a failed sms send drops the code so the resend cooldown is not held", async () => {
  const db = createDb();
  resetLimits();
  const res = await handle(post("/api/v1/auth/phone/send", { phone: PHONE }), env(), {
    query: db.query,
    now: () => db.now,
    sms: { send: async () => { throw new Error("sens failed"); } },
  });
  assert.equal(res.status, 503);
  assert.equal(db.codes.length, 0);
  const sent: Array<Sent> = [];
  assert.equal((await send(db, sent)).status, 202);
  assert.equal(sent.length, 1);
});
