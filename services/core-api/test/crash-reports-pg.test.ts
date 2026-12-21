// The app crash relay on a migrated Postgres (BILLING_PG_URL). Sign-in is the dev token, the
// rate limit is the real rate_limits table, and deps.crash captures the forwarded event.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import type { AppCrashEvent } from "../src/observability.ts";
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

test("a valid report answers 202 and forwards one event with PII scrubbed", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const events: Array<AppCrashEvent> = [];

  const res = await db.call(user, "POST", "/me/crash-reports", {
    ...validBody(),
    message: "user a@b.com 010-1234-5678",
    stack: "Error: boom\n    at f (Bearer xyz.abc.def)",
    breadcrumbs: ["opened screen", "mailed a@b.com"],
  }, { crash: (event) => events.push(event) });

  assert.equal(res.status, 202);
  assert.deepEqual(res.data, { accepted: true });
  assert.equal(events.length, 1);
  assert.equal(events[0].tags.platform, "ios");
  const forwarded = JSON.stringify(events[0]);
  for (const secret of ["a@b.com", "010-1234-5678", "xyz.abc.def"]) {
    assert.equal(forwarded.includes(secret), false, secret);
  }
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

  for (let i = 0; i < 21; i++) {
    const res = await db.call(user, "POST", "/me/crash-reports", validBody(),
      { crash: (event) => events.push(event), now: fixedNow }, { realLimits: true });
    statuses.push(res.status);
  }

  assert.deepEqual(statuses.slice(0, 20), Array(20).fill(202));
  assert.equal(statuses[20], 429);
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