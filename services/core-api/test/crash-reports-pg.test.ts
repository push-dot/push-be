// The app crash relay on a migrated Postgres (BILLING_PG_URL). Sign-in is the dev token, the
// rate limit is the real rate_limits table, and deps.crash captures the forwarded event.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { AppCrashEvent } from "../src/observability.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const validBody = () => ({
  appVersion: "1.2.3",
  build: "42",
  platform: "ios",
  osVersion: "17.2",
  message: "TypeError at line 42",
  occurredAt: "2026-12-21T00:00:00.000Z",
});

const fixedNow = () => new Date("2026-12-21T00:00:00.000Z");

test("a valid report answers 202 and forwards one event with its type and places, not its text", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const events: Array<AppCrashEvent> = [];

  const res = await db.call(user, "POST", "/me/crash-reports", {
    ...validBody(),
    message: "SyntaxError: Unexpected token 저는 결제 a@b.com 010-1234-5678",
    stack: "SyntaxError: Unexpected token 저는 결제 a@b.com 010-1234-5678\n    at parse (index.ios.bundle:10:5)\n    at f (Bearer xyz.abc.def)",
    breadcrumbs: ["opened screen", "mailed a@b.com"],
  }, { crash: (event) => events.push(event) });

  assert.equal(res.status, 202);
  assert.deepEqual(res.data, { accepted: true });
  assert.equal(events.length, 1);
  assert.equal(events[0].tags.platform, "ios");
  assert.equal(events[0].message, "SyntaxError");
  assert.equal(events[0].stack, "parse index.ios.bundle:10:5");
  const forwarded = JSON.stringify(events[0]);
  for (const secret of ["a@b.com", "010-1234-5678", "xyz.abc.def", "저는 결제"]) {
    assert.equal(forwarded.includes(secret), false, secret);
  }
});

test("a sentence a person typed leaves in no part of the forwarded event", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const events: Array<AppCrashEvent> = [];
  const typed = "the blue heron counted nine paper lanterns";

  const res = await db.call(user, "POST", "/me/crash-reports", {
    ...validBody(),
    message: `TypeError: ${typed}`,
    stack: `TypeError: ${typed}\n    at parse (index.ios.bundle:10:5)`,
    breadcrumbs: [`typed: ${typed}`],
  }, { crash: (event) => events.push(event) });

  assert.equal(res.status, 202);
  assert.equal(events.length, 1);
  assert.equal(JSON.stringify(events[0]).includes(typed), false);
});

test("an unauthenticated report answers 401 and forwards nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const events: Array<AppCrashEvent> = [];

  const res = await handle(new Request("https://core.example/api/v1/me/crash-reports", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
    body: JSON.stringify(validBody()),
  }), { APP_ENV: "development" }, {
    query: db.pg.query,
    transaction: db.pg.transaction,
    now: () => new Date(),
    crash: (event) => events.push(event),
  });

  assert.equal(res.status, 401);
  assert.equal(events.length, 0);
});

test("the 21st report in the same hour answers 429 and forwards nothing more", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const events: Array<AppCrashEvent> = [];
  const statuses: Array<number> = [];
  const queryAs = (person: { id: string; plan: string }): Query => async (sql, params = []) => {
    if (sql.includes("access_tokens")) {
      return {
        rows: [{
          id: person.id, display_name: "crash test", locale: "ko", plan: person.plan,
          subscription_status: "NONE", stripe_customer_id: null, period_ends_at: null,
          created_at: "2026-11-12T00:00:00.000Z", token_expires_at: "2099-01-01T00:00:00Z",
          is_employer: false, company_id: null, company_role: null,
        }],
        rowCount: 1,
      };
    }
    return db!.pg.query(sql, params);
  };

  for (let i = 0; i < 20; i++) {
    const res = await db.call(user, "POST", "/me/crash-reports", validBody(),
      { crash: (event) => events.push(event), now: fixedNow }, { realLimits: true });
    statuses.push(res.status);
  }
  // db.call keeps only the parsed body, so the 21st goes through handle to read the headers.
  resetLimits();
  const limited = await handle(new Request("https://core.example/api/v1/me/crash-reports", {
    method: "POST",
    headers: {
      authorization: "Bearer bots-pg",
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
    },
    body: JSON.stringify(validBody()),
  }), { APP_ENV: "production" }, {
    query: queryAs(user),
    transaction: db.pg.transaction,
    now: fixedNow,
    crash: (event) => events.push(event),
  });
  statuses.push(limited.status);

  assert.deepEqual(statuses.slice(0, 20), Array(20).fill(202));
  assert.equal(statuses[20], 429);
  assert.equal(limited.headers.get("retry-after"), "3600");
  assert.equal(events.length, 20);
});

test("bad fields answer 400 and forward nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const events: Array<AppCrashEvent> = [];
  const missingMessage = {
    appVersion: "1.2.3",
    build: "42",
    platform: "ios",
    osVersion: "17.2",
    occurredAt: "2026-12-21T00:00:00.000Z",
  };
  const cases: Array<[string, unknown]> = [
    ["platform", { ...validBody(), platform: "web" }],
    ["stack", { ...validBody(), stack: "x".repeat(65_537) }],
    ["breadcrumbs", { ...validBody(), breadcrumbs: Array(51).fill("crumb") }],
    ["breadcrumbs", { ...validBody(), breadcrumbs: ["ok", 5] }],
    ["occurredAt", { ...validBody(), occurredAt: "nope" }],
    ["message", missingMessage],
  ];

  for (const [field, body] of cases) {
    const res = await db.call(user, "POST", "/me/crash-reports", body, { crash: (event) => events.push(event) });
    assert.equal(res.status, 400);
    assert.equal(res.error?.code, "VALIDATION_ERROR");
    assert.equal(res.error?.details.field, field);
  }
  assert.equal(events.length, 0);
});