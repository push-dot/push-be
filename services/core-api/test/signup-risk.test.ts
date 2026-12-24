import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import type { Query } from "../src/db.ts";
import { sha256Hex } from "../src/http.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { emailDomain, ipBucket, noteSignup, RISK_BURST, RISK_WINDOW_MINUTES } from "../src/signup-risk.ts";
import type { Ctx } from "../src/types.ts";

const NOW = new Date("2026-10-22T00:00:30Z");
const USER = "12345678-1234-5678-1234-567812345678";

type Call = { sql: string; params: Array<unknown> };

const ctxFor = (query: Query, ip: string | null): Ctx => ({
  request: new Request("https://core.example/api/v1/auth/email/verify", {
    method: "POST",
    headers: ip === null ? {} : { "cf-connecting-ip": ip },
  }),
  env: {},
  deps: { query },
  rid: "rid-1",
  url: new URL("https://core.example/api/v1/auth/email/verify"),
  user: {
    id: "", displayName: "", locale: "ko", email: "", provider: "", plan: "FREE",
    subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null,
  },
  now: NOW,
});

const fake = () => {
  const calls: Array<Call> = [];
  let hits = 0;
  const query: Query = async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes("INTO rate_limits")) {
      hits += 1;
      return hits < RISK_BURST ? { rows: [{ hits }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("record_bot_audit_event")) {return { rows: [{ id: "audit-id" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  return { calls, query };
};

const reviewInserts = (calls: Array<Call>): Array<Call> =>
  calls.filter((call) => call.sql.includes("INSERT INTO signup_reviews"));

const auditCalls = (calls: Array<Call>): Array<Call> =>
  calls.filter((call) => call.sql.includes("record_bot_audit_event"));

beforeEach(() => resetLimits());

test("ipBucket keeps the IPv4 /24 and the IPv6 /64", () => {
  assert.equal(ipBucket("1.2.3.4"), "1.2.3");
  assert.equal(ipBucket("1.2.3.255"), "1.2.3");
  assert.equal(ipBucket("2001:db8:abcd:1234:5678:90ab:cdef:1"), "2001:db8:abcd:1234");
  assert.equal(ipBucket("2001:0db8:0000:0000:0000:0000:0000:0001"), "2001:db8:0:0");
  assert.equal(ipBucket("2001:db8::1"), "2001:db8:0:0");
  assert.equal(ipBucket("::1"), "0:0:0:0");
});

test("ipBucket is unknown for missing or unparseable addresses", () => {
  assert.equal(ipBucket(""), "unknown");
  assert.equal(ipBucket("   "), "unknown");
  assert.equal(ipBucket("not an ip"), "unknown");
  assert.equal(ipBucket("999.1.1.1"), "unknown");
  assert.equal(ipBucket("1.2.3"), "unknown");
  assert.equal(ipBucket("2001:db8:::1"), "unknown");
  assert.equal(ipBucket("2001:db8:abcd:1234:5678:90ab:cdef:1:2"), "unknown");
});

test("emailDomain keeps the registrable domain and the multi-label suffix shortcut", () => {
  assert.equal(emailDomain("person@gmail.com"), "gmail.com");
  assert.equal(emailDomain("Person@Mail.Company.CO.KR"), "company.co.kr");
  assert.equal(emailDomain("a.b.example.com"), "example.com");
  assert.equal(emailDomain("user@example.co.uk"), "example.co.uk");
  assert.equal(emailDomain(null), null);
});

test("the fifth account from one IPv4 /24 in the window is flagged with its domain", async () => {
  const db = fake();
  const ctx = ctxFor(db.query, "1.2.3.9");
  for (let i = 0; i < RISK_BURST - 1; i += 1) {await noteSignup(ctx, USER, "person@gmail.com");}
  assert.equal(reviewInserts(db.calls).length, 0);
  assert.equal(auditCalls(db.calls).length, 0);
  await noteSignup(ctx, USER, "person@mail.company.co.kr");
  const inserts = reviewInserts(db.calls);
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0].params, [USER, await sha256Hex("1.2.3"), "company.co.kr", NOW.toISOString()]);
  assert.equal(auditCalls(db.calls).length, 1);
});

test("an unknown bucket never touches the database", async () => {
  const db = fake();
  await noteSignup(ctxFor(db.query, null), USER, "person@gmail.com");
  await noteSignup(ctxFor(db.query, "garbage"), USER, "person@gmail.com");
  assert.equal(db.calls.length, 0);
});

const down: Query = async () => { throw new Error("database down"); };

test("a failing review write is swallowed and logged once", async () => {
  const warnings: Array<string> = [];
  const original = console.warn;
  console.warn = (line: string) => { warnings.push(line); };
  try {
    const ctx = ctxFor(down, "1.2.3.9");
    for (let i = 0; i < RISK_BURST; i += 1) {await noteSignup(ctx, USER, "person@gmail.com");}
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /signup-risk/);
});

test("the burst constants are the agreed numbers", () => {
  assert.equal(RISK_WINDOW_MINUTES, 10);
  assert.equal(RISK_BURST, 5);
});