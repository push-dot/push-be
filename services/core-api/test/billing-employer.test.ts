import assert from "node:assert/strict";
import { test } from "node:test";

import { createStoreReceipts } from "../src/billing/stores.ts";
import type { QueryResult } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { b64url, b64std, text64, jws, concat, tag, oid, CA, APPLE_LEAF, APPLE_MID, appleChain, certDer } from "../test-support/apple-chain.ts";
import type { ChainShape } from "../test-support/apple-chain.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = new Date("2026-10-21T00:00:00.000Z");
const MONTH = "monthly:2026-10";

type Call = { sql: string; params: Array<unknown> };
type LedgerRow = { reference: string; amount: number; userId: string | null; companyId: string | null };
type Err = { error: { code: string; message: string; details: { field?: string } | null } };

type Claims = { iss?: string; aud?: string; exp?: number; email?: string | undefined; email_verified?: boolean };
type Jwk = { kty: string; alg: string; use: string; kid: string; n?: string; e?: string };
type JwtPart = { kid?: string; iss?: string; aud?: string; bid?: string };

const parseAs = <T>(text: string): T => {
  const parsed: T = JSON.parse(text);
  return parsed;
};

const empty: QueryResult = { rows: [], rowCount: 0 };

const query: Deps["query"] = async (sql) => sql.includes("rate_limits") ? { rows: [{ hits: 1 }], rowCount: 1 } : empty;

const BUNDLE_ID = "com.push.app";
const PUBSUB_SENDER = "play-rtdn@push.iam.gserviceaccount.com";

const envOf = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production", PAYMENTS_ENABLED: "1",
  GOOGLE_OIDC_EMAIL: PUBSUB_SENDER,
  APPLE_BUNDLE_ID: BUNDLE_ID,
  IAP_PRODUCT_PRO: "ios.pro",
  IAP_PRODUCT_ULTRA: "ios.ultra",
  IAP_PRODUCT_TOPUP: "push.credits.topup",
  ...extra,
});

const tokenRow = (employer: boolean, role: string | null, plan = "FREE", subscription = "NONE", stripeCustomerId: string | null = null) => ({
  id: USER,
  display_name: "Ada",
  locale: "ko",
  plan,
  subscription_status: subscription,
  stripe_customer_id: stripeCustomerId,
  period_ends_at: null,
  created_at: NOW.toISOString(),
  token_expires_at: "2099-01-01T00:00:00Z",
  is_employer: employer,
  company_id: role ? COMPANY : null,
  company_role: role,
});

const authed = (
  seen: Array<Call>,
  employer: boolean,
  role: string | null,
  extra: Deps["query"],
  plan = "FREE",
  subscription = "NONE",
  stripeCustomerId: string | null = null,
): Deps["query"] => async (sql, params = []) => {
  seen.push({ sql, params });
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("access_tokens")) {return { rows: [tokenRow(employer, role, plan, subscription, stripeCustomerId)], rowCount: 1 };}
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: "idem-1" }], rowCount: 1 };}
  if (sql.includes("idempotency_keys")) {return empty;}
  return extra(sql, params);
};

const duplicate = (): Error => {
  return Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
};

const takeLedger = (ledger: Array<LedgerRow>) => (sql: string, params: Array<unknown>) => {
  if (!sql.includes("INSERT INTO billing_ledger")) {return null;}
  const reference = params.find((item): item is string => typeof item === "string" && (item.startsWith("monthly:") || item.startsWith("period:") || item.startsWith("tx-") || item.startsWith("top-") || item.startsWith("cs_")));
  const amount = params.find((item): item is number => typeof item === "number");
  const userId = params.includes(USER) ? USER : null;
  const companyId = params.includes(COMPANY) ? COMPANY : null;
  if (reference && ledger.some((row) => row.reference === reference)) {
    if (!sql.includes("ON CONFLICT")) {throw duplicate();}
    return empty;
  }
  ledger.push({ reference: reference ?? "", amount: amount ?? 0, userId, companyId });
  return { rows: [{ id: "ledger-" + ledger.length }], rowCount: 1 };
};

const oneOwner = (row: LedgerRow): boolean => Number((row.userId !== null && row.userId !== undefined)) + Number((row.companyId !== null && row.companyId !== undefined)) === 1;

const post = (path: string, body: unknown, key: string): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: {
    authorization: "Bearer secret-token",
    "content-type": "application/json",
    "idempotency-key": key,
  },
  body: JSON.stringify(body),
});

const get = (path: string): Request => new Request("https://core.example" + path, {
  headers: { authorization: "Bearer secret-token" },
});

const codeOf = async (res: Response): Promise<Err["error"]> => (await jsonOf<Err>(res)).error;

test("iap top-up is allowed during an active subscription and does not double insert", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, false, null, async (sql, params = []) => {
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("INSERT INTO iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
    return empty;
  }, "PRO", "ACTIVE");
  const stores: NonNullable<Deps["stores"]> = {
    verifyApple: async (signed) => {
      assert.equal(signed, "jws-top");
      return { productId: "push.credits.topup", originalTransactionId: "top-1", expiresAt: null, consumable: true };
    },
    googleLinkedToken: async () => undefined,
    verifyGoogle: async () => { throw new Error("google"); },
    decodeAppleNotification: async () => { throw new Error("apple"); },
    decodeGoogleNotification: async () => { throw new Error("google"); },
  };
  const body = { platform: "APP_STORE", productId: "push.credits.topup", signedTransaction: "jws-top" };
  const first = await handle(post("/api/v1/billing/iap/verify", body, "55555555-5555-4555-8555-555555555555"), envOf(), { query, now: () => NOW, stores });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { data: { plan: "PRO", periodEndsAt: null } });
  const second = await handle(post("/api/v1/billing/iap/verify", body, "55555555-5555-4555-8555-555555555556"), envOf(), { query, now: () => NOW, stores });
  assert.equal(second.status, 200);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0]?.amount, 9_000_000);
  assert.equal(ledger[0]?.reference, "top-1");
  assert.equal(oneOwner(ledger[0]), true);
  assert.equal(ledger[0]?.userId, USER);
  assert.equal(seen.some((call) => call.sql.includes("UPDATE users")), false);
});

const appStoreReq = (): Request => new Request("https://core.example/api/v1/billing/webhook/app-store", {
  method: "POST",
  body: "signed-payload",
});

test("apple webhook inserts one ledger row and ignores the same transaction id", async () => {
  resetLimits();
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  let decoded = 0;
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("access_tokens")) {return empty;}
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-1", live: true }], rowCount: 1 };
    }
    if (sql.includes("iap_subscriptions") && sql.toLowerCase().includes("select")) {
      return { rows: [{ user_id: USER }], rowCount: 1 };
    }
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const stores: NonNullable<Deps["stores"]> = {
    verifyApple: async () => { throw new Error("verify"); },
    googleLinkedToken: async () => undefined,
    verifyGoogle: async () => { throw new Error("verify"); },
    decodeAppleNotification: async (body) => {
      decoded += 1;
      assert.equal(body, "signed-payload");
      return { notificationType: "PURCHASE", originalTransactionId: "tx-1", productId: "ios.pro", expiresAt: "2026-11-21T00:00:00.000Z" };
    },
    decodeGoogleNotification: async () => { throw new Error("google"); },
  };
  const first = await handle(appStoreReq(), envOf(), { query, now: () => NOW, stores });
  assert.equal(first.status, 200);
  const second = await handle(appStoreReq(), envOf(), { query, now: () => NOW, stores });
  assert.equal(second.status, 200);
  assert.equal(decoded, 2);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0]?.amount, 27_000_000);
  assert.equal(ledger[0]?.reference, "period:tx-1:" + Date.parse("2026-11-21T00:00:00.000Z") / 1000);
  assert.equal(ledger[0]?.userId, USER);
  assert.equal(ledger[0]?.companyId, null);
  assert.equal(oneOwner(ledger[0]), true);
});

test("employer status grants this month once and leaves periodEndsAt null", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, true, "ADMIN", async (sql, params = []) => {
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.startsWith("SELECT 1 FROM companies")) {return empty;} // monthGranted: the fake ledger is not queried
    if (sql.includes("FROM companies")) {return { rows: [{ plan: "BASIC" }], rowCount: 1 };}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 18_000_000 }], rowCount: 1 };}
    return empty;
  });
  const deps = { query, now: () => NOW };
  const first = await handle(get("/api/v1/billing"), envOf(), deps);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    data: {
      subscriptionStatus: "ACTIVE",
      plan: "BASIC",
      periodEndsAt: null,
      balanceMicroCredits: 18_000_000,
      reservedMicroCredits: 0,
      monthlyMicroCredits: 18_000_000,
      spentMicroCredits: 0,
      audience: "EMPLOYER",
      source: "STRIPE",
      provider: "toss",
      currency: "KRW",
      prices: { BASIC: 29_000, PRO: 140_000, ULTRA: 280_000, pack: 14_000 },
      renewsAt: null,
      canceled: false,
      paymentsEnabled: true,
      creditsRefillAt: "2026-11-01T00:00:00.000Z",
    },
  });
  const second = await handle(get("/api/v1/billing"), envOf(), deps);
  assert.equal(second.status, 200);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0]?.reference, MONTH + ":BASIC");
  assert.equal(ledger[0]?.amount, 18_000_000);
  assert.equal(ledger[0]?.companyId, COMPANY);
  assert.equal(ledger[0]?.userId, null);
});

test("a null employer plan grants nothing and has no source", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, true, "MEMBER", async (sql) => {
    if (sql.includes("FROM companies")) {return { rows: [{ plan: null }], rowCount: 1 };}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 0 }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { plan: null; source: null; periodEndsAt: null; subscriptionStatus: string; audience: string } }>(res);
  assert.equal(body.data.audience, "EMPLOYER");
  assert.equal(body.data.plan, null);
  assert.equal(body.data.source, null);
  assert.equal(body.data.periodEndsAt, null);
  assert.equal(body.data.subscriptionStatus, "NONE");
  assert.equal("creditsRefillAt" in body.data, false);
  assert.equal(seen.some((call) => call.sql.includes("INSERT INTO billing_ledger")), false);
});

test("personal status names the first instant of the next UTC month as the credits refill time", async () => {
  const cases = [
    ["2026-11-12T10:00:00.000Z", "2026-12-01T00:00:00.000Z"],
    ["2026-12-31T23:59:59.000Z", "2027-01-01T00:00:00.000Z"],
    ["2026-11-30T23:59:59.999Z", "2026-12-01T00:00:00.000Z"],
    ["2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
    ["2027-01-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z"],
    ["2028-02-29T12:00:00.000Z", "2028-03-01T00:00:00.000Z"],
  ] as const;
  for (const [now, refill] of cases) {
    resetLimits();
    const query = authed([], false, null, async (sql) => sql.includes("balance_after") ? { rows: [{ balance_after: 0 }], rowCount: 1 } : empty);
    const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => new Date(now) });
    assert.equal(res.status, 200);
    assert.equal((await jsonOf<{ data: { creditsRefillAt?: string } }>(res)).data.creditsRefillAt, refill, now);
  }
});

test("personal status keeps the pro monthly amount and prefers an active store", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, false, null, async (sql, params = []) => {
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-1", expires_at: "2026-12-10T00:00:00.000Z", live: true, plan: "PRO", platform: "APP_STORE", bundle_id: "com.push.app" }], rowCount: 1 };
    }
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 30_000_000 }], rowCount: 1 };}
    return empty;
  }, "PRO", "ACTIVE");
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { audience: string; source: string; plan: string; balanceMicroCredits: number } }>(res);
  assert.equal(body.data.audience, "PERSONAL");
  assert.equal(body.data.source, "APP_STORE");
  assert.equal(body.data.plan, "PRO");
  assert.equal(body.data.balanceMicroCredits, 30_000_000);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0]?.amount, 27_000_000);
  assert.equal(ledger[0]?.reference, "period:tx-1:" + Date.parse("2026-12-10T00:00:00.000Z") / 1000);
  assert.equal(ledger[0]?.userId, USER);
  assert.equal(ledger[0]?.companyId, null);
});

test("employer pro status reports the allowance and settled member spend", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, true, "ADMIN", async (sql) => {
    if (sql.includes("FROM companies")) {return { rows: [{ plan: "PRO" }], rowCount: 1 };}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 90_000_000 }], rowCount: 1 };}
    if (sql.includes("ai_usage")) {return { rows: [{ spent: 4200 }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { monthlyMicroCredits: number; spentMicroCredits: number } }>(res);
  assert.equal(body.data.monthlyMicroCredits, 90_000_000);
  assert.equal(body.data.spentMicroCredits, 4200);
  const spend = seen.find((call) => call.sql.includes("ai_usage"));
  assert.ok(spend);
  assert.equal(spend.sql.includes("SETTLED"), true);
  assert.equal(spend.sql.includes("company_members"), true);
  assert.equal(spend.sql.includes("FROM companies"), false);
  assert.equal(spend.sql.includes("balance_after"), false);
  assert.equal(spend.params.includes(COMPANY), true);
  assert.equal(spend.params.includes("2026-10-01T00:00:00.000Z"), true);
  assert.equal(spend.params.includes("2026-11-01T00:00:00.000Z"), true);
});

test("a null employer plan reports zero monthly credits", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, true, "MEMBER", async (sql) => {
    if (sql.includes("FROM companies")) {return { rows: [{ plan: null }], rowCount: 1 };}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 0 }], rowCount: 1 };}
    return empty;
  });
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { monthlyMicroCredits: number; plan: null } }>(res);
  assert.equal(body.data.plan, null);
  assert.equal(body.data.monthlyMicroCredits, 0);
});

test("personal pro status reports the allowance and that user's settled spend", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, false, null, async (sql) => {
    if (sql.includes("iap_subscriptions")) {return empty;}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 30_000_000 }], rowCount: 1 };}
    if (sql.includes("ai_usage")) {return { rows: [{ spent: 9000 }], rowCount: 1 };}
    return empty;
  }, "PRO", "ACTIVE");
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { monthlyMicroCredits: number; spentMicroCredits: number } }>(res);
  assert.equal(body.data.monthlyMicroCredits, 27_000_000);
  assert.equal(body.data.spentMicroCredits, 9000);
  const spend = seen.find((call) => call.sql.includes("ai_usage"));
  assert.ok(spend);
  assert.equal(spend.sql.includes("company_members"), false);
  assert.equal(spend.sql.includes("user_id"), true);
  assert.equal(spend.params.includes(USER), true);
});

test("a blank personal plan uses the free monthly allowance", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, false, null, async (sql) => {
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 0 }], rowCount: 1 };}
    return empty;
  }, "");
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { plan: string | null; monthlyMicroCredits: number; spentMicroCredits: number } }>(res);
  assert.equal(body.data.plan, null);
  assert.equal(body.data.monthlyMicroCredits, 1_800_000);
  assert.equal(body.data.spentMicroCredits, 0);
});

test("a missing ai_usage relation reports zero spend", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const missing = Object.assign(new Error('relation "ai_usage" does not exist'), { code: "42P01" });
  const query = authed(seen, true, "ADMIN", async (sql) => {
    if (sql.includes("FROM companies")) {return { rows: [{ plan: "BASIC" }], rowCount: 1 };}
    if (sql.includes("balance_after")) {return { rows: [{ balance_after: 18_000_000 }], rowCount: 1 };}
    if (sql.includes("ai_usage")) {throw missing;}
    return empty;
  });
  const res = await handle(get("/api/v1/billing"), envOf(), { query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await jsonOf<{ data: { spentMicroCredits: number; monthlyMicroCredits: number } }>(res);
  assert.equal(body.data.monthlyMicroCredits, 18_000_000);
  assert.equal(body.data.spentMicroCredits, 0);
});

test("iap verify without a store port or key is not configured and does not fetch", async () => {
  resetLimits();
  let fetched = 0;
  const seen: Array<Call> = [];
  const query = authed(seen, false, null, async () => empty, "FREE", "NONE");
  const fetchImpl = (async () => {
    fetched += 1;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: "jws" }, "66666666-6666-4666-8666-666666666666"),
    envOf({ APPLE_BUNDLE_ID: undefined }),
    { query, now: () => NOW, fetch: fetchImpl },
  );
  assert.equal(res.status, 503);
  assert.equal((await codeOf(res)).code, "BILLING_MISCONFIGURED");
  assert.equal(fetched, 0);
});


const flipSig = (token: string): string => {
  const parts = token.split(".");
  const packed = parts[2].replaceAll("-", "+").replaceAll("_", "/");
  const sig = Uint8Array.from(atob(packed + "=".repeat((4 - (packed.length % 4)) % 4)), (char) => char.charCodeAt(0));
  sig[0] ^= 255;
  return `${parts[0]}.${parts[1]}.${b64url(sig)}`;
};

const p256 = async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pem = `-----BEGIN PUBLIC KEY-----\n${b64std(spki)}\n-----END PUBLIC KEY-----`;
  const token = await jws({ notificationType: "DID_RENEW", originalTransactionId: "tx-1", productId: "ios.pro" }, pair.privateKey);
  return { pem, token, bad: flipSig(token), privateKey: pair.privateKey };
};

const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
const OAUTH_TOKEN = "https://oauth2.googleapis.com/token";

const rsaOidc = async (kid: string) => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "RSA", alg: "RS256", use: "sig", kid, n: exported.n, e: exported.e };
  const signText = async (claims: string) => {
    const head = text64(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
    const body = text64(claims);
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`)));
    return `${head}.${body}.${b64url(sig)}`;
  };
  const sign = (payload: Claims) => signText(JSON.stringify({ email: PUBSUB_SENDER, email_verified: true, ...payload }));
  return { jwk, sign, signText };
};

const certsFetch = (keys: Array<Jwk>, hits?: { n: number }, maxAge = 3600): typeof fetch => (async (input: RequestInfo | URL) => {
  if (hits) {hits.n += 1;}
  if (String(input) !== GOOGLE_CERTS) {return new Response("no", { status: 500 });}
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { "cache-control": `public, max-age=${maxAge}` },
  });
});

const serviceAccount = async (email: string): Promise<string> => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${b64std(pkcs8)}\n-----END PRIVATE KEY-----`;
  return JSON.stringify({ client_email: email, private_key: pem });
};

const storeHook = (path: string, body: string, authorization?: string): Request => new Request("https://core.example" + path, {
  method: "POST",
  headers: authorization ? { authorization } : {},
  body,
});

const rejectQuery = (): Deps["query"] => async (sql) => {
  if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
  if (sql.includes("INSERT INTO billing_ledger")) {throw new Error("ledger");}
  return empty;
};

test("an unverified store webhook is rejected", async () => {
  resetLimits();
  const key = await p256();
  const chain = await appleChain();
  const other = await appleChain();
  const oidc = await rsaOidc("oidc-webhook");
  const query = rejectQuery();
  const audience = "push-google-webhook";
  const inner = await jws({ originalTransactionId: "tx-1", productId: "ios.pro", expiresDate: 1_792_886_400_000 }, chain.privateKey);
  const appleBody = await jws({ notificationType: "DID_RENEW", data: { bundleId: BUNDLE_ID, signedTransactionInfo: inner } }, chain.privateKey, { x5c: chain.x5c });
  const playBody = JSON.stringify({ signedPayload: "not.a.pubsub" });
  const oidcJwt = await oidc.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600 });
  const googleEnv = { GOOGLE_OIDC_AUDIENCE: audience };
  const certs = certsFetch([oidc.jwk]);
  const forged = await handle(
    storeHook("/api/v1/billing/webhook/app-store", key.bad),
    envOf(),
    { query, now: () => NOW },
  );
  assert.equal(forged.status, 400);
  assert.equal((await codeOf(forged)).message, "invalid webhook signature");
  const unsigned = await handle(
    storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data: btoa(JSON.stringify({ subscriptionNotification: { notificationType: 2 } })) } })),
    envOf({ GOOGLE_PLAY_KEY: key.pem }),
    { query, now: () => NOW },
  );
  assert.equal(unsigned.status, 400);
  assert.equal((await codeOf(unsigned)).message, "invalid webhook signature");
  const nested = await handle(
    storeHook("/api/v1/billing/webhook/app-store", await jws({ notificationType: "DID_RENEW", data: { bundleId: BUNDLE_ID, signedTransactionInfo: flipSig(inner) } }, chain.privateKey, { x5c: chain.x5c })),
    envOf({ APPLE_ROOT_PEM: chain.rootPem }),
    { query, now: () => NOW },
  );
  assert.equal(nested.status, 400);
  assert.equal((await codeOf(nested)).message, "invalid webhook signature");
  const bare = await handle(
    storeHook("/api/v1/billing/webhook/app-store", key.token),
    envOf({ APPLE_ROOT_PEM: chain.rootPem }),
    { query, now: () => NOW },
  );
  assert.equal(bare.status, 400);
  assert.equal((await codeOf(bare)).message, "invalid webhook signature");
  const rooted = await handle(
    storeHook("/api/v1/billing/webhook/app-store", appleBody),
    envOf({ APPLE_ROOT_PEM: chain.rootPem }),
    { query, now: () => NOW },
  );
  assert.equal(rooted.status, 200);
  const wrongRoot = await handle(
    storeHook("/api/v1/billing/webhook/app-store", appleBody),
    envOf({ APPLE_ROOT_PEM: other.rootPem }),
    { query, now: () => NOW },
  );
  assert.equal(wrongRoot.status, 400);
  assert.equal((await codeOf(wrongRoot)).message, "invalid webhook signature");
  const rawRoot = await handle(
    storeHook("/api/v1/billing/webhook/app-store", appleBody),
    envOf({ APPLE_ROOT_PEM: "not-a-cert" }),
    { query, now: () => NOW },
  );
  assert.equal(rawRoot.status, 503);
  assert.equal((await codeOf(rawRoot)).code, "BILLING_MISCONFIGURED");
  const missingRoot = await handle(
    storeHook("/api/v1/billing/webhook/app-store", appleBody),
    envOf(),
    { query, now: () => NOW },
  );
  assert.equal(missingRoot.status, 400);
  assert.equal((await codeOf(missingRoot)).message, "invalid webhook signature");
  const googleOk = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + oidcJwt),
    envOf(googleEnv),
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(googleOk.status, 400);
  assert.equal((await codeOf(googleOk)).message, "invalid webhook signature");
  const googlePush = await handle(
    storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data: btoa(JSON.stringify({ subscriptionNotification: { notificationType: 2 } })) } }), "Bearer " + oidcJwt),
    envOf(googleEnv),
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(googlePush.status, 200);
  const googleBare = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody),
    envOf(googleEnv),
    { query, now: () => NOW },
  );
  assert.equal(googleBare.status, 400);
  assert.equal((await codeOf(googleBare)).message, "invalid webhook signature");
  const googleAud = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + oidcJwt),
    envOf({ ...googleEnv, GOOGLE_OIDC_AUDIENCE: "other-audience" }),
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(googleAud.status, 400);
  assert.equal((await codeOf(googleAud)).message, "invalid webhook signature");
  const googleIss = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + await oidc.sign({ iss: "https://evil.example", aud: audience, exp: NOW.getTime() / 1000 + 600 })),
    envOf(googleEnv),
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(googleIss.status, 400);
  assert.equal((await codeOf(googleIss)).message, "invalid webhook signature");
  const googleBadSig = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + flipSig(oidcJwt)),
    envOf(googleEnv),
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(googleBadSig.status, 400);
  assert.equal((await codeOf(googleBadSig)).message, "invalid webhook signature");
  const googleNoAud = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + oidcJwt),
    envOf(),
    { query, now: () => NOW },
  );
  assert.equal(googleNoAud.status, 503);
  assert.equal((await codeOf(googleNoAud)).code, "BILLING_MISCONFIGURED");
  const otherKey = await rsaOidc("oidc-webhook-other");
  const googleWrongKey = await handle(
    storeHook("/api/v1/billing/webhook/google-play", playBody, "Bearer " + await otherKey.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600 })),
    envOf(googleEnv),
    { query, now: () => NOW, fetch: certsFetch([{ ...oidc.jwk, kid: "oidc-webhook-other" }]) },
  );
  assert.equal(googleWrongKey.status, 400);
  assert.equal((await codeOf(googleWrongKey)).message, "invalid webhook signature");
});

const appleNote = async (shape: ChainShape = {}) => {
  const chain = await appleChain(shape);
  const inner = await jws({ originalTransactionId: "tx-1", productId: "ios.pro", expiresDate: 1_792_886_400_000 }, chain.privateKey);
  const body = await jws({ notificationType: "DID_RENEW", data: { bundleId: BUNDLE_ID, signedTransactionInfo: inner } }, chain.privateKey, { x5c: chain.x5c });
  return handle(storeHook("/api/v1/billing/webhook/app-store", body), envOf({ APPLE_ROOT_PEM: chain.rootPem }), { query, now: () => NOW });
};

test("an app store chain that only reaches Apple's root is not enough", async () => {
  resetLimits();
  assert.equal((await appleNote()).status, 200);
  const forged = {
    // A certificate Apple issued for something else, used to sign a leaf of the sender's own.
    endEntityIssuer: await appleNote({ mid: [APPLE_MID] }),
    noReceiptMarker: await appleNote({ leaf: [] }),
    noWwdrMarker: await appleNote({ mid: [CA] }),
    expiredLeaf: await appleNote({ leafValidity: ["240101000000Z", "250101000000Z"] }),
    leafOnly: await (async () => {
      const chain = await appleChain();
      const body = await jws({ notificationType: "DID_RENEW", data: { bundleId: BUNDLE_ID } }, chain.privateKey, { x5c: chain.x5c.slice(0, 1) });
      return handle(storeHook("/api/v1/billing/webhook/app-store", body), envOf({ APPLE_ROOT_PEM: chain.rootPem }), { query, now: () => NOW });
    })(),
  };
  for (const [name, res] of Object.entries(forged)) {
    assert.equal(res.status, 400, name);
    assert.equal((await codeOf(res)).message, "invalid webhook signature", name);
  }
});

test("an app store notification for another app is rejected", async () => {
  resetLimits();
  const chain = await appleChain();
  const inner = await jws({ originalTransactionId: "tx-1", productId: "ios.pro", expiresDate: 1_792_886_400_000 }, chain.privateKey);
  const note = async (data: { bundleId?: string }, env: Partial<CoreEnv> = {}) => {
    const body = await jws({ notificationType: "DID_RENEW", data: { signedTransactionInfo: inner, ...data } }, chain.privateKey, { x5c: chain.x5c });
    return handle(storeHook("/api/v1/billing/webhook/app-store", body), envOf({ APPLE_ROOT_PEM: chain.rootPem, ...env }), { query, now: () => NOW });
  };
  assert.equal((await note({ bundleId: BUNDLE_ID })).status, 200);
  for (const [name, res] of Object.entries({ other: await note({ bundleId: "other.app" }), missing: await note({}) })) {
    assert.equal(res.status, 400, name);
    assert.equal((await codeOf(res)).message, "invalid webhook signature", name);
  }
  assert.equal((await note({ bundleId: BUNDLE_ID }, { APPLE_BUNDLE_ID: "" })).status, 503);
});

test("a google play push signed for another service account is rejected", async () => {
  resetLimits();
  const oidc = await rsaOidc("oidc-sender");
  const audience = "push-google-webhook";
  const body = JSON.stringify({ message: { data: btoa(JSON.stringify({ subscriptionNotification: { notificationType: 2 } })) } });
  const send = async (claims: Claims, extra: Partial<CoreEnv> = {}) => handle(
    storeHook("/api/v1/billing/webhook/google-play", body, "Bearer " + await oidc.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600, ...claims })),
    envOf({ GOOGLE_OIDC_AUDIENCE: audience, ...extra }),
    { query: rejectQuery(), now: () => NOW, fetch: certsFetch([oidc.jwk]) },
  );
  assert.equal((await send({})).status, 200);
  for (const claims of [{ email: "someone@else.iam.gserviceaccount.com" }, { email_verified: false }, { email: undefined }]) {
    const res = await send(claims);
    assert.equal(res.status, 400, JSON.stringify(claims));
    assert.equal((await codeOf(res)).message, "invalid webhook signature");
  }
  const unset = await send({}, { GOOGLE_OIDC_EMAIL: undefined });
  assert.equal(unset.status, 503);
});

const noStores = {
  verifyApple: async () => { throw new Error("apple"); },
  googleLinkedToken: async () => undefined,
  verifyGoogle: async () => { throw new Error("google"); },
  decodeAppleNotification: async () => { throw new Error("apple"); },
  decodeGoogleNotification: async () => { throw new Error("google"); },
};

test("a store transaction already claimed by another account is refused", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, false, null, async (sql, params = []) => {
    const taken = capture(sql, params);
    if (taken) {return taken;}
    return empty;
  });
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    verifyApple: async () => ({ productId: "ios.pro", originalTransactionId: "tx-shared", expiresAt: null, consumable: false }),
  };
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: "jws" }, "88888888-8888-4888-8888-888888888881"),
    envOf(),
    { query, now: () => NOW, stores },
  );
  assert.equal(res.status, 409);
  assert.equal((await codeOf(res)).code, "CONFLICT");
  const claim = seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"));
  assert.match(claim?.sql ?? "", /WHERE iap_subscriptions\.user_id = EXCLUDED\.user_id RETURNING user_id/);
  assert.equal(ledger.length, 0);
  assert.equal(seen.some((call) => call.sql.includes("UPDATE users")), false);
});

test("a consumed top-up transaction cannot be replayed from another account", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, false, null, async (sql, params = []) => capture(sql, params) ?? empty);
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    verifyApple: async () => ({ productId: "push.credits.topup", originalTransactionId: "top-shared", expiresAt: null, consumable: true }),
  };
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "push.credits.topup", signedTransaction: "jws" }, "88888888-8888-4888-8888-888888888882"),
    envOf(),
    { query, now: () => NOW, stores },
  );
  assert.equal(res.status, 409);
  const claim = seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"));
  assert.equal(claim?.params[6], "CONSUMED");
  assert.equal(claim?.params[7], false);
  assert.equal(ledger.length, 0);
});

test("an expired subscription receipt does not upgrade the plan", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query = authed(seen, false, null, async () => empty);
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    verifyApple: async () => ({ productId: "ios.pro", originalTransactionId: "tx-old", expiresAt: "2026-09-01T00:00:00.000Z", consumable: false }),
  };
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: "jws" }, "88888888-8888-4888-8888-888888888883"),
    envOf(),
    { query, now: () => NOW, stores },
  );
  assert.equal(res.status, 400);
  assert.equal(seen.some((call) => call.sql.includes("iap_subscriptions") || call.sql.includes("UPDATE users")), false);
});

const claimQuery = (seen: Array<Call>): Deps["query"] => authed(seen, false, null, async (sql) => {
  if (sql.includes("INSERT INTO iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
  return empty;
});

const partJson = (part: string): JwtPart => {
  const pad = part.replaceAll("-", "+").replaceAll("_", "/");
  const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
  return parseAs<JwtPart>(new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))));
};

test("device apple verify checks the x5c chain then the App Store Server API", async () => {
  resetLimits();
  const chain = await appleChain();
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
  const apiKey = `-----BEGIN PRIVATE KEY-----\n${b64std(pkcs8)}\n-----END PRIVATE KEY-----`;
  const signed = (bundleId: string, extra: { revocationDate?: number; isUpgraded?: boolean } = {}) => jws({
    bundleId, productId: "ios.pro", originalTransactionId: "tx-apple", transactionId: "tx-apple", expiresDate: Date.parse("2026-11-21T00:00:00Z"), type: "Auto-Renewable Subscription", ...extra,
  }, chain.privateKey, { x5c: chain.x5c });
  const env = envOf({
    APPLE_ROOT_PEM: chain.rootPem,
    APPLE_BUNDLE_ID: "com.push.app",
    APPLE_IAP_KEY: apiKey,
    APPLE_IAP_KEY_ID: "key-1",
    APPLE_ISSUER_ID: "issuer-1",
  });
  let fetched = 0;
  let echo = "";
  let mode: "echo" | "other" = "echo";
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetched += 1;
    assert.match(String(input), /https:\/\/api\.storekit\.itunes\.apple\.com\/inApps\/v1\/transactions\/tx-apple$/);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const [head, body] = auth.slice("Bearer ".length).split(".");
    assert.equal(partJson(head ?? "").kid, "key-1");
    const claims = partJson(body ?? "");
    assert.equal(claims.iss, "issuer-1");
    assert.equal(claims.aud, "appstoreconnect-v1");
    assert.equal(claims.bid, "com.push.app");
    const signedInfo = mode === "echo"
      ? echo
      : await jws({ bundleId: "com.push.app", productId: "ios.other", originalTransactionId: "tx-apple", expiresDate: Date.parse("2026-11-21T00:00:00Z") }, chain.privateKey, { x5c: chain.x5c });
    return Response.json({ signedTransactionInfo: signedInfo });
  }) as typeof fetch;
  const verify = async (token: string, key: string, use: CoreEnv = env, seen: Array<Call> = []) => handle(
    post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: token }, key),
    use,
    { query: claimQuery(seen), now: () => NOW, fetch: fetchImpl },
  );
  echo = await signed("com.push.app");
  const seen: Array<Call> = [];
  const ok = await verify(echo, "99999999-9999-4999-8999-999999999991", env, seen);
  assert.equal(ok.status, 200);
  assert.equal(seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"))?.params[7], false);
  assert.equal(fetched, 1);
  assert.deepEqual(await ok.json(), { data: { plan: "PRO", periodEndsAt: "2026-11-21T00:00:00Z" } });
  const beforeRejects = fetched;
  const otherApp = await verify(await signed("com.evil.app"), "99999999-9999-4999-8999-999999999992");
  assert.equal(otherApp.status, 400);
  const revoked = await verify(await signed("com.push.app", { revocationDate: 1 }), "99999999-9999-4999-8999-999999999993");
  assert.equal(revoked.status, 400);
  const forged = await verify(flipSig(await signed("com.push.app")), "99999999-9999-4999-8999-999999999994");
  assert.equal(forged.status, 400);
  assert.equal(fetched, beforeRejects);
  const upgradedSeen: Array<Call> = [];
  echo = await signed("com.push.app", { isUpgraded: true });
  const upgraded = await verify(echo, "99999999-9999-4999-8999-99999999999e", env, upgradedSeen);
  assert.equal(upgraded.status, 200);
  assert.deepEqual(await upgraded.json(), { data: { plan: "FREE", periodEndsAt: null } });
  assert.equal(upgradedSeen.some((call) => /INSERT INTO (iap_subscriptions|billing_ledger)|UPDATE (users|iap_subscriptions)/.test(call.sql)), false);
  echo = await signed("com.push.app");
  mode = "other";
  const mismatch = await verify(echo, "99999999-9999-4999-8999-999999999995");
  assert.equal(mismatch.status, 400);
  const beforeMissing = fetched;
  const unconfigured = await verify(echo, "99999999-9999-4999-8999-999999999996", envOf({ APPLE_ROOT_PEM: chain.rootPem, APPLE_BUNDLE_ID: "com.push.app" }));
  assert.equal(unconfigured.status, 503);
  assert.equal((await codeOf(unconfigured)).code, "BILLING_MISCONFIGURED");
  assert.equal(fetched, beforeMissing);
});

test("push-bot app store purchases verify against their own bundle and products, and the Push app's stay as they were", async () => {
  resetLimits();
  const chain = await appleChain();
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
  const apiKey = `-----BEGIN PRIVATE KEY-----\n${b64std(pkcs8)}\n-----END PRIVATE KEY-----`;
  const env = envOf({
    APPLE_ROOT_PEM: chain.rootPem,
    APPLE_BUNDLE_ID: "com.push.app",
    APPLE_BOT_BUNDLE_ID: "app.push.bot",
    IAP_BOT_PRODUCT_PRO: "push.bot.pro.monthly",
    IAP_BOT_PRODUCT_ULTRA: "push.bot.ultra.monthly",
    IAP_BOT_PRODUCT_TOPUP: "push.bot.credits.topup",
    APPLE_IAP_KEY: apiKey,
    APPLE_IAP_KEY_ID: "key-1",
    APPLE_ISSUER_ID: "issuer-1",
  });
  const bids: Array<string | undefined> = [];
  let echo = "";
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    bids.push(partJson(auth.slice("Bearer ".length).split(".")[1] ?? "").bid);
    return Response.json({ signedTransactionInfo: echo });
  }) as typeof fetch;
  let n = 0;
  const buy = async (bundleId: string, productId: string, use: CoreEnv = env) => {
    n += 1;
    echo = await jws({
      bundleId, productId, originalTransactionId: `tx-bundle-${n}`, transactionId: `tx-bundle-${n}`, expiresDate: Date.parse("2026-11-21T00:00:00Z"), type: "Auto-Renewable Subscription",
    }, chain.privateKey, { x5c: chain.x5c });
    const seen: Array<Call> = [];
    const res = await handle(
      post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId, signedTransaction: echo }, `99999999-9999-4999-8999-9999999a${String(n).padStart(4, "0")}`),
      use,
      { query: claimQuery(seen), now: () => NOW, fetch: fetchImpl },
    );
    const claimed = seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"))?.params[8];
    return { status: res.status, body: res.status === 200 ? await res.json() : await codeOf(res), claimed };
  };
  assert.deepEqual(await buy("app.push.bot", "push.bot.pro.monthly"), { status: 200, body: { data: { plan: "PRO", periodEndsAt: "2026-11-21T00:00:00Z" } }, claimed: "app.push.bot" });
  assert.deepEqual(await buy("app.push.bot", "push.bot.ultra.monthly"), { status: 200, body: { data: { plan: "ULTRA", periodEndsAt: "2026-11-21T00:00:00Z" } }, claimed: "app.push.bot" });
  assert.deepEqual(await buy("com.push.app", "ios.pro"), { status: 200, body: { data: { plan: "PRO", periodEndsAt: "2026-11-21T00:00:00Z" } }, claimed: "com.push.app" });
  assert.deepEqual(bids, ["app.push.bot", "app.push.bot", "com.push.app"]);
  for (const [bundleId, productId] of [["app.push.bot", "ios.pro"], ["com.push.app", "push.bot.pro.monthly"]]) {
    const crossed = await buy(bundleId ?? "", productId ?? "");
    assert.equal(crossed.status, 400, `${bundleId} ${productId}`);
    assert.equal(crossed.claimed, undefined);
  }
  const before = bids.length;
  const unknownApp = await buy("app.push.bot", "push.bot.pro.monthly", { ...env, APPLE_BOT_BUNDLE_ID: undefined });
  assert.equal(unknownApp.body?.code, "BILLING_MISCONFIGURED");
  assert.equal(unknownApp.status, 503);
  assert.equal(bids.length, before);
  const pushOnly = await buy("com.push.app", "ios.pro", envOf({ APPLE_ROOT_PEM: chain.rootPem, APPLE_IAP_KEY: apiKey, APPLE_IAP_KEY_ID: "key-1", APPLE_ISSUER_ID: "issuer-1" }));
  assert.deepEqual(pushOnly, { status: 200, body: { data: { plan: "PRO", periodEndsAt: "2026-11-21T00:00:00Z" } }, claimed: "com.push.app" });
  assert.equal(bids.at(-1), "com.push.app");
  const noProducts = { IAP_PRODUCT_PRO: undefined, IAP_PRODUCT_ULTRA: undefined, IAP_PRODUCT_TOPUP: undefined } as const;
  const noBotProducts = { IAP_BOT_PRODUCT_PRO: undefined, IAP_BOT_PRODUCT_ULTRA: undefined, IAP_BOT_PRODUCT_TOPUP: undefined } as const;
  // Only the receipt's own app must be complete: the other app being half set does not touch it.
  const botBundleOnly = { ...env, ...noBotProducts };
  assert.equal((await buy("com.push.app", "ios.pro", botBundleOnly)).status, 200);
  const botNoProducts = await buy("app.push.bot", "ios.pro", botBundleOnly);
  assert.equal(botNoProducts.status, 503);
  assert.equal(botNoProducts.body?.code, "BILLING_MISCONFIGURED");
  const botProductsOnly = { ...env, APPLE_BOT_BUNDLE_ID: undefined };
  assert.equal((await buy("com.push.app", "ios.pro", botProductsOnly)).status, 200);
  const botOnly = { ...env, APPLE_BUNDLE_ID: undefined, ...noProducts };
  assert.equal((await buy("app.push.bot", "push.bot.pro.monthly", botOnly)).status, 200);
  assert.equal((await buy("com.other.app", "ios.pro")).status, 400);
});

test("an app store notification from push-bot grants by the push-bot products", async () => {
  resetLimits();
  const chain = await appleChain();
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("SELECT user_id") && sql.includes("FROM iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const env = envOf({ APPLE_ROOT_PEM: chain.rootPem, APPLE_BOT_BUNDLE_ID: "app.push.bot", IAP_BOT_PRODUCT_ULTRA: "push.bot.ultra.monthly" });
  const note = async (bundleId: string, productId: string, use: CoreEnv = env) => {
    const inner = await jws({ originalTransactionId: `tx-note-${bundleId}-${productId}`, productId, expiresDate: Date.parse("2026-12-01T00:00:00Z") }, chain.privateKey);
    const body = await jws({ notificationType: "DID_RENEW", data: { bundleId, signedTransactionInfo: inner } }, chain.privateKey, { x5c: chain.x5c });
    return handle(storeHook("/api/v1/billing/webhook/app-store", body), use, { query, now: () => NOW });
  };
  assert.equal((await note("app.push.bot", "push.bot.ultra.monthly")).status, 200);
  assert.equal(seen.find((call) => call.sql.includes("UPDATE iap_subscriptions") && call.params[0] === "tx-note-app.push.bot-push.bot.ultra.monthly")?.params[1], "push.bot.ultra.monthly");
  assert.equal((await note(BUNDLE_ID, "ios.pro")).status, 200);
  assert.equal((await note("app.push.bot", "ios.pro")).status, 400);
  assert.equal((await note(BUNDLE_ID, "push.bot.ultra.monthly")).status, 400);
  const unconfigured = await note("app.push.bot", "push.bot.ultra.monthly", { ...env, APPLE_BOT_BUNDLE_ID: undefined });
  assert.equal(unconfigured.status, 503);
  assert.equal((await codeOf(unconfigured)).code, "BILLING_MISCONFIGURED");
});

test("apple verify follows the signed environment and marks sandbox", async () => {
  resetLimits();
  const chain = await appleChain();
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
  const apiKey = `-----BEGIN PRIVATE KEY-----\n${b64std(pkcs8)}\n-----END PRIVATE KEY-----`;
  const env = envOf({
    STORE_SANDBOX_USER_IDS: USER,
    APPLE_ROOT_PEM: chain.rootPem,
    APPLE_BUNDLE_ID: "com.push.app",
    APPLE_IAP_KEY: apiKey,
    APPLE_IAP_KEY_ID: "key-1",
    APPLE_ISSUER_ID: "issuer-1",
  });
  const tx = (environment: "Sandbox" | "Production", id: string) => jws({
    bundleId: "com.push.app",
    productId: "ios.pro",
    originalTransactionId: id,
    transactionId: id,
    environment,
    expiresDate: Date.parse("2026-11-21T00:00:00Z"),
    type: "Auto-Renewable Subscription",
  }, chain.privateKey, { x5c: chain.x5c });
  const hosts: Array<string> = [];
  let echoed = "";
  let swap = false;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    hosts.push(String(input));
    const info = swap
      ? await tx("Production", "tx-sand")
      : echoed;
    return Response.json({ signedTransactionInfo: info });
  }) as typeof fetch;
  const run = async (token: string, id: string, key: string) => {
    const seen: Array<Call> = [];
    const res = await handle(
      post("/api/v1/billing/iap/verify", { platform: "APP_STORE", productId: "ios.pro", signedTransaction: token }, key),
      env,
      { query: claimQuery(seen), now: () => NOW, fetch: fetchImpl },
    );
    return { res, seen };
  };
  echoed = await tx("Production", "tx-live");
  const live = await run(echoed, "tx-live", "99999999-9999-4999-8999-999999999981");
  assert.equal(live.res.status, 200);
  assert.match(hosts[0] ?? "", /^https:\/\/api\.storekit\.itunes\.apple\.com\/inApps\/v1\/transactions\/tx-live$/);
  assert.equal(live.seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"))?.params[7], false);
  echoed = await tx("Sandbox", "tx-sand");
  const sand = await run(echoed, "tx-sand", "99999999-9999-4999-8999-999999999982");
  assert.equal(sand.res.status, 200);
  assert.match(hosts[1] ?? "", /^https:\/\/api\.storekit-sandbox\.itunes\.apple\.com\/inApps\/v1\/transactions\/tx-sand$/);
  assert.equal(sand.seen.find((call) => call.sql.includes("INSERT INTO iap_subscriptions"))?.params[7], true);
  assert.deepEqual(await sand.res.json(), { data: { plan: "PRO", periodEndsAt: "2026-11-21T00:00:00Z" } });
  swap = true;
  const mismatch = await run(echoed, "tx-sand", "99999999-9999-4999-8999-999999999983");
  assert.equal(mismatch.res.status, 400);
  assert.match(hosts[2] ?? "", /api\.storekit-sandbox\.itunes\.apple\.com/);
  assert.equal(mismatch.seen.some((call) => call.sql.includes("INSERT INTO iap_subscriptions")), false);
});

test("a sandbox app store notification is marked sandbox", async () => {
  resetLimits();
  const chain = await appleChain();
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("SELECT user_id") && sql.includes("FROM iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    if (sql.includes("INSERT INTO billing_ledger")) {return empty;}
    return empty;
  };
  const note = async (environment: "Sandbox" | "Production", id: string) => {
    const inner = await jws({
      originalTransactionId: id,
      productId: "ios.pro",
      environment,
      expiresDate: Date.parse("2026-12-01T00:00:00Z"),
    }, chain.privateKey);
    return jws({ notificationType: "DID_RENEW", data: { bundleId: BUNDLE_ID, environment, signedTransactionInfo: inner } }, chain.privateKey, { x5c: chain.x5c });
  };
  const env = envOf({ APPLE_ROOT_PEM: chain.rootPem, STORE_SANDBOX_USER_IDS: USER });
  const sand = await handle(storeHook("/api/v1/billing/webhook/app-store", await note("Sandbox", "tx-note-sand")), env, { query, now: () => NOW });
  assert.equal(sand.status, 200);
  const sandUpdate = seen.find((call) => call.sql.includes("UPDATE iap_subscriptions") && call.params[0] === "tx-note-sand");
  assert.equal(sandUpdate?.params[3], true);
  const live = await handle(storeHook("/api/v1/billing/webhook/app-store", await note("Production", "tx-note-live")), env, { query, now: () => NOW });
  assert.equal(live.status, 200);
  const liveUpdate = seen.find((call) => call.sql.includes("UPDATE iap_subscriptions") && call.params[0] === "tx-note-live");
  assert.equal(liveUpdate?.params[3], false);
});

test("a non-json google play key is not sent as a bearer", async () => {
  resetLimits();
  let fetched = 0;
  const fetchImpl = (async () => {
    fetched += 1;
    return Response.json({});
  }) as typeof fetch;
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId: "push.credits.topup", purchaseToken: "tok-1" }, "99999999-9999-4999-8999-99999999997a"),
    envOf({ GOOGLE_PLAY_KEY: "play-token", GOOGLE_PLAY_PACKAGE: "com.push.app", IAP_PRODUCT_TOPUP: "push.credits.topup" }),
    { query: claimQuery([]), now: () => NOW, fetch: fetchImpl },
  );
  assert.equal(res.status, 503);
  assert.equal((await codeOf(res)).code, "BILLING_MISCONFIGURED");
  assert.equal(fetched, 0);
});

test("google verify grants only a purchased product or a live subscription", async () => {
  resetLimits();
  const urls: Array<string> = [];
  const reply = (body: unknown): typeof fetch => (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url === OAUTH_TOKEN) {return Response.json({ access_token: "ya29.play", expires_in: 3600 });}
    return Response.json(body);
  });
  const env = envOf({
    GOOGLE_PLAY_KEY: await serviceAccount("play-state@push.iam.gserviceaccount.com"),
    GOOGLE_PLAY_PACKAGE: "com.push.app",
    IAP_PRODUCT_TOPUP: "push.credits.topup",
    IAP_PRODUCT_PRO: "pro",
  });
  const verify = (productId: string, fetchImpl: typeof fetch, key: string) => handle(
    post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId, purchaseToken: "tok-1" }, key),
    env,
    { query: claimQuery([]), now: () => NOW, fetch: fetchImpl },
  );
  const pending = await verify("push.credits.topup", reply({ purchaseState: 2, orderId: "GPA.1" }), "99999999-9999-4999-8999-99999999999a");
  assert.equal(pending.status, 400);
  const paid = await verify("push.credits.topup", reply({ purchaseState: 0, orderId: "GPA.1" }), "99999999-9999-4999-8999-99999999999b");
  assert.equal(paid.status, 200);
  assert.match(urls[1] ?? "", /\/purchases\/products\/push\.credits\.topup\/tokens\/tok-1$/);
  const lapsed = await verify("pro", reply({ subscriptionState: "SUBSCRIPTION_STATE_EXPIRED", lineItems: [{ productId: "pro" }] }), "99999999-9999-4999-8999-99999999999c");
  assert.equal(lapsed.status, 400);
  const live = await verify("pro", reply({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", lineItems: [{ productId: "pro", expiryTime: "2026-11-21T00:00:00Z" }] }), "99999999-9999-4999-8999-99999999999d");
  assert.equal(live.status, 200);
  assert.match(urls[3] ?? "", /\/purchases\/subscriptionsv2\/tokens\/tok-1$/);
  assert.equal(urls.filter((url) => url === OAUTH_TOKEN).length, 1);
});

test("google verify follows linkedPurchaseToken to the known row, retires it and grants nothing", async () => {
  resetLimits();
  const links = new Map([["tok-new", "tok-mid"], ["tok-mid", "tok-old"]]);
  const urls: Array<string> = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url === OAUTH_TOKEN) {return Response.json({ access_token: "ya29.play", expires_in: 3600 });}
    const token = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    return Response.json({
      subscriptionState: token === "tok-new" ? "SUBSCRIPTION_STATE_ACTIVE" : "SUBSCRIPTION_STATE_EXPIRED",
      linkedPurchaseToken: links.get(token),
      lineItems: [{ productId: "ultra", expiryTime: "2026-11-21T00:00:00Z" }],
    });
  }) as typeof fetch;
  const seen: Array<Call> = [];
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId: "ultra", purchaseToken: "tok-new" }, "99999999-9999-4999-8999-99999999998a"),
    envOf({
      GOOGLE_PLAY_KEY: await serviceAccount("play-linked@push.iam.gserviceaccount.com"),
      GOOGLE_PLAY_PACKAGE: "com.push.app",
      IAP_PRODUCT_PRO: "pro",
      IAP_PRODUCT_ULTRA: "ultra",
    }),
    {
      query: authed(seen, false, null, async (sql, params = []) => {
        if (sql.includes("INSERT INTO iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
        if (sql.startsWith("SELECT user_id FROM iap_subscriptions") && params[0] === "tok-old") {return { rows: [{ user_id: USER }], rowCount: 1 };}
        return empty;
      }),
      now: () => NOW,
      fetch: fetchImpl,
    },
  );
  assert.equal(res.status, 200);
  assert.equal(urls.filter((url) => url.includes("/subscriptionsv2/tokens/tok-mid")).length, 1);
  const retire = seen.find((call) => call.sql.includes("SET status = 'REPLACED'"));
  assert.deepEqual(retire?.params, ["tok-old", USER]);
  assert.equal(seen.find((call) => call.sql.includes("INSERT INTO billing_ledger"))?.params[2], 0);
});

test("google verify exchanges a service account for an access token", async () => {
  resetLimits();
  const key = await serviceAccount("play-exchange@push.iam.gserviceaccount.com");
  const calls: Array<{ url: string; auth: string }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get("authorization") ?? "" });
    if (url === OAUTH_TOKEN) {return Response.json({ access_token: "ya29.test", expires_in: 3600 });}
    return Response.json({ purchaseState: 0, orderId: "GPA.1" });
  }) as typeof fetch;
  const env = envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "app.push.mobile", IAP_PRODUCT_TOPUP: "push.credits.topup" });
  const verify = (id: string, now: Date) => handle(
    post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId: "push.credits.topup", purchaseToken: "tok-1" }, id),
    env,
    { query: claimQuery([]), now: () => now, fetch: fetchImpl },
  );
  const res = await verify("99999999-9999-4999-8999-9999999999a1", NOW);
  assert.equal(res.status, 200);
  assert.equal(calls[0]?.url, OAUTH_TOKEN);
  assert.equal(calls[1]?.auth, "Bearer ya29.test");
  assert.equal(calls[1]?.url?.endsWith("/purchases/products/push.credits.topup/tokens/tok-1"), true);
  const again = await verify("99999999-9999-4999-8999-9999999999a2", NOW);
  assert.equal(again.status, 200);
  assert.equal(calls.filter((call) => call.url === OAUTH_TOKEN).length, 1);
  const later = await verify("99999999-9999-4999-8999-9999999999a3", new Date(NOW.getTime() + 3600 * 1000));
  assert.equal(later.status, 200);
  assert.equal(calls.filter((call) => call.url === OAUTH_TOKEN).length, 2);
  assert.equal(calls.at(-2)?.url, OAUTH_TOKEN);
  assert.equal(calls.at(-1)?.auth, "Bearer ya29.test");
});

test("an active in-app plan can change without a second grant for the same transaction", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query = authed(seen, false, null, async (sql, params = []) => {
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("INSERT INTO iap_subscriptions")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  }, "PRO", "ACTIVE");
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    verifyApple: async () => ({ productId: "ios.ultra", originalTransactionId: "tx-up", expiresAt: "2026-11-21T00:00:00.000Z", consumable: false }),
  };
  const body = { platform: "APP_STORE", productId: "ios.ultra", signedTransaction: "jws" };
  const first = await handle(post("/api/v1/billing/iap/verify", body, "99999999-9999-4999-8999-9999999999b1"), envOf(), { query, now: () => NOW, stores });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { data: { plan: "ULTRA", periodEndsAt: "2026-11-21T00:00:00Z" } });
  const second = await handle(post("/api/v1/billing/iap/verify", body, "99999999-9999-4999-8999-9999999999b2"), envOf(), { query, now: () => NOW, stores });
  assert.equal(second.status, 200);
  assert.equal(ledger.filter((row) => row.reference.startsWith("period:tx-up:")).length, 1);
});

const storeReq = () => storeHook("/api/v1/billing/webhook/app-store", "signed");

test("a store expiration drops the personal plan", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("status IN ('CONSUMED', 'REFUNDED') AS topup FROM iap_subscriptions")) {return { rows: [{ user_id: USER, topup: false }], rowCount: 1 };}
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-1", live: true }], rowCount: 1 };
    }
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    decodeAppleNotification: async () => ({ notificationType: "EXPIRED", originalTransactionId: "tx-1", productId: "ios.pro", expiresAt: "2026-10-01T00:00:00.000Z" }),
  };
  const first = await handle(storeReq(), envOf(), { query, now: () => NOW, stores });
  assert.equal(first.status, 200);
  const update = seen.find((call) => call.sql.includes("UPDATE users"));
  assert.match(update?.sql ?? "", /plan = COALESCE\(s\.plan_before, 'FREE'\)/);
  assert.match(update?.sql ?? "", /plan_before IS NULL THEN 'CANCELED'/);
  assert.equal(update?.params[0], USER);
  const second = await handle(storeReq(), envOf(), { query, now: () => NOW, stores });
  assert.equal(second.status, 200);
});

test("a google pubsub renewal updates the plan once", async () => {
  resetLimits();
  const oidc = await rsaOidc("oidc-renew");
  const audience = "push-google-webhook";
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-renew", live: true }], rowCount: 1 };
    }
    if (sql.includes("iap_subscriptions") && sql.toLowerCase().includes("select")) {return { rows: [{ user_id: USER }], rowCount: 1 };}
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const note = {
    packageName: "app.push.mobile",
    subscriptionNotification: { notificationType: 2, purchaseToken: "tx-renew", subscriptionId: "ios.pro" },
  };
  const body = JSON.stringify({ message: { data: btoa(JSON.stringify(note)), messageId: "1" }, subscription: "projects/p/subscriptions/play" });
  const jwt = await oidc.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600 });
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: audience, GOOGLE_PLAY_PACKAGE: "app.push.mobile" });
  const certs = certsFetch([oidc.jwk]);
  const renewedAt = "2027-06-01T00:00:00.000Z";
  const playEnv = envOf({
    GOOGLE_OIDC_AUDIENCE: audience,
    GOOGLE_PLAY_PACKAGE: "app.push.mobile",
    GOOGLE_PLAY_KEY: JSON.stringify({ client_email: "svc@test", private_key: "unused" }),
  });
  const port = createStoreReceipts(playEnv, certs, NOW);
  const stores: NonNullable<Deps["stores"]> = {
    ...port,
    googleLinkedToken: async () => undefined,
    verifyGoogle: async (purchaseToken, productId, subscription) => {
      assert.equal(purchaseToken, "tx-renew");
      assert.equal(productId, "ios.pro");
      assert.equal(subscription, true);
      return { productId: "ios.pro", originalTransactionId: "tx-renew", expiresAt: renewedAt, consumable: false };
    },
  };
  const req = () => storeHook("/api/v1/billing/webhook/google-play", body, "Bearer " + jwt);
  const first = await handle(req(), playEnv, { query, now: () => NOW, fetch: certs, stores });
  assert.equal(first.status, 200);
  const second = await handle(req(), playEnv, { query, now: () => NOW, fetch: certs, stores });
  assert.equal(second.status, 200);
  assert.equal(ledger.filter((row) => row.reference === "period:tx-renew:" + Date.parse(renewedAt) / 1000).length, 1);
  const update = seen.find((call) => call.sql.includes("UPDATE users") && call.params.includes("PRO"));
  assert.equal(update?.params[1], "PRO");
  assert.equal(update?.params[2], renewedAt);
  const iap = seen.find((call) => call.sql.includes("UPDATE iap_subscriptions") && call.params[0] === "tx-renew");
  assert.equal(iap?.params[2], renewedAt);
  const wrong = {
    packageName: "com.evil.app",
    subscriptionNotification: { notificationType: 2, purchaseToken: "tx-renew", subscriptionId: "ios.pro" },
  };
  const rejected = await handle(
    storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data: btoa(JSON.stringify(wrong)) } }), "Bearer " + jwt),
    env,
    { query, now: () => NOW, fetch: certs },
  );
  assert.equal(rejected.status, 400);
});

test("a stale store expiration does not downgrade a newer subscription", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("status IN ('CONSUMED', 'REFUNDED') AS topup FROM iap_subscriptions")) {
      return { rows: [{ user_id: USER, topup: false }], rowCount: 1 };
    }
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-new", live: true }], rowCount: 1 };
    }
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    decodeAppleNotification: async () => ({
      notificationType: "EXPIRED",
      originalTransactionId: "tx-old",
      productId: "ios.pro",
      expiresAt: "2026-10-01T00:00:00.000Z",
    }),
  };
  const res = await handle(storeHook("/api/v1/billing/webhook/app-store", "signed"), envOf(), { query, now: () => NOW, stores });
  assert.equal(res.status, 200);
  assert.equal(seen.some((call) => call.sql.includes("UPDATE users") && call.sql.includes("'FREE'")), false);
});

test("a stale store renewal does not overwrite the current plan", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const ledger: Array<LedgerRow> = [];
  const capture = takeLedger(ledger);
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    const taken = capture(sql, params);
    if (taken) {return taken;}
    if (sql.includes("SELECT user_id FROM iap_subscriptions WHERE original_transaction_id")) {
      return { rows: [{ user_id: USER }], rowCount: 1 };
    }
    if (sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
      return { rows: [{ original_transaction_id: "tx-new", live: true }], rowCount: 1 };
    }
    if (sql.includes("UPDATE")) {return { rows: [{ id: USER }], rowCount: 1 };}
    return empty;
  };
  const stores: NonNullable<Deps["stores"]> = {
    ...noStores,
    decodeAppleNotification: async () => ({
      notificationType: "DID_RENEW",
      originalTransactionId: "tx-old",
      productId: "ios.pro",
      expiresAt: "2026-11-21T00:00:00.000Z",
    }),
  };
  const res = await handle(storeHook("/api/v1/billing/webhook/app-store", "signed"), envOf(), { query, now: () => NOW, stores });
  assert.equal(res.status, 200);
  assert.equal(seen.some((call) => call.sql.includes("UPDATE users") && call.params[1] === "PRO"), false);
  assert.equal(ledger.filter((row) => row.reference === "tx-old").length, 0);
});

test("google oidc keys are cached until a new kid or the max-age", async () => {
  resetLimits();
  const firstKey = await rsaOidc("oidc-cache-a");
  const secondKey = await rsaOidc("oidc-cache-b");
  const audience = "push-google-webhook";
  let calls = 0;
  let keys: Array<Jwk> = [firstKey.jwk];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls += 1;
    if (String(input) !== GOOGLE_CERTS) {return new Response("no", { status: 500 });}
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { "cache-control": "public, max-age=60" },
    });
  }) as typeof fetch;
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: audience });
  const postNote = (token: string, stamp: Date) => handle(
    storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data: btoa("{}") } }), "Bearer " + token),
    env,
    { query: rejectQuery(), now: () => stamp, fetch: fetchImpl },
  );
  const claims = (stamp: Date) => ({ iss: "https://accounts.google.com", aud: audience, exp: stamp.getTime() / 1000 + 600 });
  const tokenA = await firstKey.sign(claims(NOW));
  assert.equal((await postNote(tokenA, NOW)).status, 200);
  assert.equal((await postNote(tokenA, NOW)).status, 200);
  assert.equal(calls, 1);
  keys = [firstKey.jwk, secondKey.jwk];
  const tokenB = await secondKey.sign(claims(NOW));
  assert.equal((await postNote(tokenB, NOW)).status, 200);
  assert.equal(calls, 2);
  assert.equal((await postNote(tokenA, NOW)).status, 200);
  assert.equal(calls, 2);
  const minute = new Date(NOW.getTime() + 61_000);
  assert.equal((await postNote(await firstKey.sign(claims(minute)), minute)).status, 200);
  assert.equal(calls, 2);
  const later = new Date(NOW.getTime() + 3_601_000);
  assert.equal((await postNote(await firstKey.sign(claims(later)), later)).status, 200);
  assert.equal(calls, 3);
});

test("google oidc keys without cache-control live an hour and outlive a failed refetch by at most a day", async () => {
  resetLimits();
  const oidcKey = await rsaOidc("oidc-stale");
  const audience = "push-google-webhook";
  let calls = 0;
  let down = false;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls += 1;
    if (down || String(input) !== GOOGLE_CERTS) {return new Response("no", { status: 503 });}
    return new Response(JSON.stringify({ keys: [oidcKey.jwk] }), { status: 200 });
  }) as typeof fetch;
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: audience });
  const postNote = async (stamp: Date) => handle(
    storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data: btoa("{}") } }),
      "Bearer " + await oidcKey.sign({ iss: "https://accounts.google.com", aud: audience, exp: stamp.getTime() / 1000 + 600 })),
    env,
    { query: rejectQuery(), now: () => stamp, fetch: fetchImpl },
  );
  const start = new Date(NOW.getTime() + 86_400_000);
  assert.equal((await postNote(start)).status, 200);
  assert.equal((await postNote(new Date(start.getTime() + 60_000))).status, 200);
  assert.equal(calls, 1);
  down = true;
  assert.equal((await postNote(new Date(start.getTime() + 3_601_000))).status, 200);
  assert.equal(calls, 2);
  assert.equal((await postNote(new Date(start.getTime() + 3_600_000 + 86_400_000))).status, 200);
  assert.equal((await postNote(new Date(start.getTime() + 3_601_000 + 86_400_000))).status, 502);
});

test("an expired google oidc bearer is rejected", async () => {
  resetLimits();
  const oidc = await rsaOidc("oidc-expired");
  const audience = "push-google-webhook";
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: audience });
  const body = JSON.stringify({ message: { data: btoa(JSON.stringify({ subscriptionNotification: { notificationType: 2 } })) } });
  const hook = async (claims: Claims) => handle(
    storeHook("/api/v1/billing/webhook/google-play", body, "Bearer " + await oidc.sign({ iss: "https://accounts.google.com", aud: audience, ...claims })),
    env,
    { query: rejectQuery(), now: () => NOW, fetch: certsFetch([oidc.jwk]) },
  );
  assert.equal((await hook({ exp: NOW.getTime() / 1000 - 1 })).status, 400);
  assert.equal((await hook({})).status, 400);
  assert.equal((await hook({ exp: NOW.getTime() / 1000 + 60 })).status, 200);
});

test("a refunded credit top-up keeps the plan; a refunded subscription still ends it", async () => {
  const chain = await appleChain();
  const env = envOf({ APPLE_ROOT_PEM: chain.rootPem, IAP_PRODUCT_PRO: "ios.pro", IAP_PRODUCT_TOPUP: "push.credits.topup" });
  const refund = async (id: string, productId: string) => {
    const inner = await jws({ originalTransactionId: id, productId, environment: "Production" }, chain.privateKey);
    return jws({ notificationType: "REFUND", data: { bundleId: BUNDLE_ID, environment: "Production", signedTransactionInfo: inner } }, chain.privateKey, { x5c: chain.x5c });
  };
  for (const [id, productId, downgrades] of [["tx-topup", "push.credits.topup", false], ["tx-pro", "ios.pro", true]] as const) {
    resetLimits();
    const seen: Array<Call> = [];
    const query: Deps["query"] = async (sql, params = []) => {
      seen.push({ sql, params });
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("status IN ('CONSUMED', 'REFUNDED') AS topup FROM iap_subscriptions")) {
        return { rows: [{ user_id: USER, topup: productId === "push.credits.topup", product_id: productId }], rowCount: 1 };
      }
      if (downgrades && sql.includes("SELECT original_transaction_id, expires_at, (expires_at IS NULL")) {
        return { rows: [{ original_transaction_id: id, live: true }], rowCount: 1 };
      }
      return empty;
    };
    const res = await handle(storeHook("/api/v1/billing/webhook/app-store", await refund(id, productId)), env, { query, now: () => NOW });
    assert.equal(res.status, 200);
    assert.ok(seen.some((call) => call.sql.includes("UPDATE iap_subscriptions SET status = CASE") && call.params[0] === id), id);
    assert.equal(seen.some((call) => call.sql.includes("UPDATE users") && call.sql.includes("'FREE'")), downgrades, id);
  }
});

test("google play: a voided one-time purchase is a refund; a canceled pending purchase and a voided subscription order are not", async () => {
  const oidc = await rsaOidc("oidc-voided");
  const audience = "push-google-webhook";
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: audience, GOOGLE_PLAY_PACKAGE: "app.push.mobile", IAP_PRODUCT_TOPUP: "push.credits.topup" });
  const jwt = await oidc.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600 });
  const cases = [
    [{ voidedPurchaseNotification: { purchaseToken: "tok-void", orderId: "GPA.1", productType: 2, refundType: 1 } }, true],
    [{ oneTimeProductNotification: { version: "1.0", notificationType: 2, purchaseToken: "tok-void", sku: "push.credits.topup" } }, false],
    [{ voidedPurchaseNotification: { purchaseToken: "tok-void", orderId: "GPA.2", productType: 1, refundType: 1 } }, false],
  ] as const;
  for (const [note, refunds] of cases) {
    resetLimits();
    const seen: Array<Call> = [];
    const query: Deps["query"] = async (sql, params = []) => {
      seen.push({ sql, params });
      if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
      if (sql.includes("FROM iap_subscriptions")) {return { rows: [{ user_id: USER, topup: true, product_id: "push.credits.topup" }], rowCount: 1 };}
      return empty;
    };
    const body = JSON.stringify({ message: { data: btoa(JSON.stringify({ packageName: "app.push.mobile", ...note })) } });
    const res = await handle(storeHook("/api/v1/billing/webhook/google-play", body, "Bearer " + jwt), env, { query, now: () => NOW, fetch: certsFetch([oidc.jwk]) });
    assert.equal(res.status, 200);
    const name = JSON.stringify(note);
    assert.equal(seen.some((call) => call.sql.includes("UPDATE iap_subscriptions") && call.params[0] === "tok-void"), refunds, name);
    assert.equal(seen.some((call) => call.sql.includes("INSERT INTO billing_ledger") && call.params.includes("REFUND")), refunds, name);
    assert.equal(seen.some((call) => call.sql.includes("UPDATE users") && call.sql.includes("'FREE'")), false, name);
  }
});

test("google verify keeps a deferred replacement on the line item in effect, in either line order", async () => {
  const key = await serviceAccount("play-deferred@push.iam.gserviceaccount.com");
  const env = envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "com.push.app" });
  const current = { productId: "ultra", expiryTime: "2026-12-02T09:00:00Z", deferredItemReplacement: { productId: "pro" } };
  const next = { productId: "pro", expiryTime: "2027-01-02T09:00:00Z" };
  for (const lineItems of [[current, next], [next, current]]) {
    const fetchImpl = (async (input: RequestInfo | URL) => String(input) === OAUTH_TOKEN
      ? Response.json({ access_token: "ya29.deferred", expires_in: 3600 })
      : Response.json({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", linkedPurchaseToken: "tok-old", lineItems })) as typeof fetch;
    for (const asked of ["ultra", "pro"]) {
      const receipt = await createStoreReceipts(env, fetchImpl, NOW).verifyGoogle("tok-new", asked, true);
      assert.equal(receipt.productId, "ultra");
      assert.equal(receipt.expiresAt, "2026-12-02T09:00:00Z");
      assert.equal(receipt.deferredProductId, "pro");
      assert.equal(receipt.linkedPurchaseToken, "tok-old");
    }
  }
});

test("google verify finds the line in effect when the deferred replacement keeps its product, and flags a grace period", async () => {
  const key = await serviceAccount("play-same@push.iam.gserviceaccount.com");
  const env = envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "com.push.app" });
  const lineItems = [{ productId: "pro", expiryTime: "2026-12-02T09:00:00Z", deferredItemReplacement: { productId: "pro" } }];
  for (const [state, grace] of [["SUBSCRIPTION_STATE_ACTIVE", false], ["SUBSCRIPTION_STATE_IN_GRACE_PERIOD", true]] as const) {
    const fetchImpl = (async (input: RequestInfo | URL) => String(input) === OAUTH_TOKEN
      ? Response.json({ access_token: "ya29.same", expires_in: 3600 })
      : Response.json({ subscriptionState: state, lineItems })) as typeof fetch;
    const receipt = await createStoreReceipts(env, fetchImpl, NOW).verifyGoogle("tok-same", "pro", true);
    assert.equal(receipt.productId, "pro");
    assert.equal(receipt.expiresAt, "2026-12-02T09:00:00Z");
    assert.equal(receipt.deferredProductId, "pro");
    assert.equal(receipt.grace, grace);
  }
});

test("a thrown fetch while walking Play links ends the walk instead of failing", async () => {
  const key = await serviceAccount("play-walk@push.iam.gserviceaccount.com");
  const env = envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "com.push.app" });
  const fetchImpl = (async (input: RequestInfo | URL) => {
    if (String(input) === OAUTH_TOKEN) {return Response.json({ access_token: "ya29.walk", expires_in: 3600 });}
    throw new TypeError("network down");
  }) as typeof fetch;
  assert.equal(await createStoreReceipts(env, fetchImpl, NOW).googleLinkedToken("tok-mid"), undefined);
});

test("a linked token chain that comes back to the new purchase does not retire that purchase", async () => {
  resetLimits();
  const links = new Map([["tok-loop", "tok-back"], ["tok-back", "tok-loop"]]);
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === OAUTH_TOKEN) {return Response.json({ access_token: "ya29.play", expires_in: 3600 });}
    return Response.json({
      subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
      linkedPurchaseToken: links.get(decodeURIComponent(url.slice(url.lastIndexOf("/") + 1))),
      lineItems: [{ productId: "ultra", expiryTime: "2026-11-21T00:00:00Z" }],
    });
  }) as typeof fetch;
  const seen: Array<Call> = [];
  const res = await handle(
    post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId: "ultra", purchaseToken: "tok-loop" }, "99999999-9999-4999-8999-9999999999b1"),
    envOf({ GOOGLE_PLAY_KEY: await serviceAccount("play-loop@push.iam.gserviceaccount.com"), GOOGLE_PLAY_PACKAGE: "com.push.app", IAP_PRODUCT_ULTRA: "ultra" }),
    { query: claimQuery(seen), now: () => NOW, fetch: fetchImpl },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { data: { plan: "ULTRA", periodEndsAt: "2026-11-21T00:00:00Z" } });
  assert.equal(seen.some((call) => call.sql.includes("SET status = 'REPLACED'")), false);
});

// A webhook or verify call that must be refused without touching the balance or the plan.
const refusal = async (name: string, request: Request, env: CoreEnv, status: number, code: string, message: string, fetchImpl?: typeof fetch): Promise<void> => {
  resetLimits();
  const seen: Array<Call> = [];
  const res = await handle(request, env, { query: claimQuery(seen), now: () => NOW, fetch: fetchImpl });
  assert.equal(res.status, status, name);
  const error = await codeOf(res);
  assert.equal(error.code, code, name);
  assert.equal(error.message, message, name);
  assert.deepEqual(seen.filter((call) => /^(INSERT INTO billing_ledger|WITH before|INSERT INTO iap_subscriptions|UPDATE iap_subscriptions|UPDATE users)/.test(call.sql)), [], name);
};

const signedRaw = async (head: string, body: string, privateKey: CryptoKey): Promise<string> => {
  const data = `${text64(head)}.${text64(body)}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(data)));
  return `${data}.${b64url(sig)}`;
};

const refundNotice = (from: Awaited<ReturnType<typeof appleChain>>, inner?: string, x5c = from.x5c) =>
  jws({ notificationType: "REFUND", data: { bundleId: BUNDLE_ID, signedTransactionInfo: inner } }, from.privateKey, { x5c });

test("a malformed App Store signature or certificate chain is refused", async () => {
  const chain = await appleChain();
  // A SubjectPublicKeyInfo with an algorithm OpenSSL does not know.
  const midSpki = tag(0x30, concat(tag(0x30, oid("1.2.3.4")), tag(0x03, Uint8Array.from([0, 0]))));
  const badKeyChain = await appleChain({ midSpki });
  const good = await jws({ originalTransactionId: "tx-1", productId: "ios.pro" }, chain.privateKey);
  const [head, payload] = good.split(".");
  const cases: Array<[string, Awaited<ReturnType<typeof appleChain>>, string]> = [
    ["transaction header is not JSON", chain, await refundNotice(chain, await signedRaw("nope", "{}", chain.privateKey))],
    ["transaction signature is not base64", chain, await refundNotice(chain, `${head}.${payload}.!!!`)],
    ["signed transaction is not JSON", chain, await refundNotice(chain, await signedRaw('{"alg":"ES256"}', "nope", chain.privateKey))],
    ["notification header is not JSON", chain, `${text64("nope")}.e30.AA`],
    ["x5c entry is not a certificate", chain, await refundNotice(chain, good, [b64std(new TextEncoder().encode("not a certificate")), chain.x5c[1]])],
    ["intermediate key cannot be read", badKeyChain, await refundNotice(badKeyChain)],
  ];
  for (const [name, from, body] of cases) {
    await refusal(name, storeHook("/api/v1/billing/webhook/app-store", body), envOf({ APPLE_ROOT_PEM: from.rootPem }), 400, "VALIDATION_ERROR", "invalid webhook signature");
  }
});

const AUDIENCE = "push-google-webhook";
const playHook = (data: string, token: string): Request =>
  storeHook("/api/v1/billing/webhook/google-play", JSON.stringify({ message: { data } }), "Bearer " + token);
const refundData = btoa(JSON.stringify({ subscriptionNotification: { notificationType: 12, purchaseToken: "tx-1" } }));
const pubsubClaims = { iss: "https://accounts.google.com", aud: AUDIENCE, exp: NOW.getTime() / 1000 + 600 };

test("a malformed Google push token or signing key is refused", async () => {
  const oidc = await rsaOidc("oidc-malformed");
  const [head, claims] = (await oidc.sign(pubsubClaims)).split(".");
  const unusable = text64(JSON.stringify({ alg: "RS256", kid: "oidc-unusable" }));
  const cases: Array<[string, string, Array<Jwk>]> = [
    ["header is not JSON", `${text64("nope")}.e30.AA`, [oidc.jwk]],
    ["signature is not base64", `${head}.${claims}.!!!`, [oidc.jwk]],
    ["claims are not JSON", await oidc.signText("nope"), [oidc.jwk]],
    ["published key cannot be imported", `${unusable}.e30.AA`, [{ kty: "RSA", alg: "RS256", use: "sig", kid: "oidc-unusable" }]],
  ];
  for (const [name, token, keys] of cases) {
    await refusal(name, playHook(refundData, token), envOf({ GOOGLE_OIDC_AUDIENCE: AUDIENCE }), 400, "VALIDATION_ERROR", "invalid webhook signature", certsFetch(keys));
  }
});

test("an unreadable store notification body is refused", async () => {
  const oidc = await rsaOidc("oidc-unreadable");
  const token = await oidc.sign(pubsubClaims);
  const env = envOf({ GOOGLE_OIDC_AUDIENCE: AUDIENCE });
  const cases: Array<[string, Request]> = [
    ["App Store body is broken JSON", storeHook("/api/v1/billing/webhook/app-store", "{broken")],
    ["Play data is not base64", playHook("!!!", token)],
    ["Play data is not JSON", playHook(btoa("not json"), token)],
  ];
  for (const [name, request] of cases) {
    await refusal(name, request, env, 400, "VALIDATION_ERROR", "invalid webhook signature", certsFetch([oidc.jwk]));
  }
});

test("a wrong store key or an unreachable Google key server is an error that grants nothing", async () => {
  const chain = await appleChain();
  await refusal("RS256 named for an EC certificate", storeHook("/api/v1/billing/webhook/app-store", await jws({}, chain.privateKey, { alg: "RS256", x5c: chain.x5c })),
    envOf({ APPLE_ROOT_PEM: chain.rootPem }), 400, "VALIDATION_ERROR", "invalid webhook signature");
  const certs: Array<[string, typeof fetch]> = [
    ["certs request fails", async () => { throw new Error("offline"); }],
    ["certs answer is not JSON", async () => new Response("<html>")],
  ];
  for (const [index, [name, fetchImpl]] of certs.entries()) {
    const token = `${text64(JSON.stringify({ alg: "RS256", kid: `oidc-down-${index}` }))}.e30.AA`;
    await refusal(name, playHook(refundData, token), envOf({ GOOGLE_OIDC_AUDIENCE: AUDIENCE }), 502, "PROVIDER_ERROR", "store request failed", fetchImpl);
  }
  const keys: Array<[string, string]> = [
    ["Play key is broken JSON", "{broken"],
    ["Play key has no account", "{}"],
    ["Play private key is unreadable", JSON.stringify({ client_email: "bad@push.iam.gserviceaccount.com", private_key: "!!!" })],
  ];
  for (const [index, [name, key]] of keys.entries()) {
    const request = post("/api/v1/billing/iap/verify", { platform: "GOOGLE_PLAY", productId: "push.credits.topup", purchaseToken: "tok-1" }, `99999999-9999-4999-8999-9999999999c${index}`);
    await refusal(name, request, envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "com.push.app" }), 503, "BILLING_MISCONFIGURED", "google play is not configured",
      async () => { throw new Error("must not call Google"); });
  }
});

test("Apple's own answer must be about the same purchase, and says whether it is a pack or a test purchase", async () => {
  const chain = await appleChain();
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
  const env = envOf({
    APPLE_ROOT_PEM: chain.rootPem, APPLE_BUNDLE_ID: BUNDLE_ID, APPLE_IAP_KEY_ID: "key-1", APPLE_ISSUER_ID: "issuer-1",
    APPLE_IAP_KEY: `-----BEGIN PRIVATE KEY-----\n${b64std(pkcs8)}\n-----END PRIVATE KEY-----`,
  });
  const tx = (extra: Record<string, string> = {}) => jws({
    bundleId: BUNDLE_ID, productId: "ios.pack", originalTransactionId: "tx-own", transactionId: "tx-own",
    environment: "Production", type: "Consumable", ...extra,
  }, chain.privateKey, { x5c: chain.x5c });
  const sent = await tx();
  const verify = async (answer: string) =>
    createStoreReceipts(env, async () => Response.json({ signedTransactionInfo: answer }), NOW).verifyApple(sent);
  const own = await verify(sent);
  assert.deepEqual([own.consumable, own.sandbox], [true, false]);
  await assert.rejects(verify(await tx({ originalTransactionId: "tx-other" })), /purchase is not valid/);
  await assert.rejects(verify(await tx({ productId: "ios.ultra" })), /purchase is not valid/);
});

test("a Google test purchase is marked as one, and its revocation and expiry notices are read as what they are", async () => {
  const key = await serviceAccount("play-flags@push.iam.gserviceaccount.com");
  const oidc = await rsaOidc("oidc-flags");
  const audience = "push-google-webhook";
  const env = envOf({ GOOGLE_PLAY_KEY: key, GOOGLE_PLAY_PACKAGE: "com.push.app", GOOGLE_OIDC_AUDIENCE: audience });
  const answering = (body: JsonObject) => createStoreReceipts(env, (async (input: RequestInfo | URL) => String(input) === OAUTH_TOKEN
    ? Response.json({ access_token: "ya29.flags", expires_in: 3600 })
    : Response.json(body)), NOW);
  assert.equal((await answering({ purchaseState: 0, purchaseType: 0 }).verifyGoogle("tok", "pack", false)).sandbox, true);
  const test_ = await answering({ subscriptionState: "SUBSCRIPTION_STATE_ACTIVE", testPurchase: {}, lineItems: [{ productId: "pro" }] }).verifyGoogle("tok", "pro", true);
  assert.equal(test_.sandbox, true);

  const jwt = await oidc.sign({ iss: "https://accounts.google.com", aud: audience, exp: NOW.getTime() / 1000 + 600 });
  const stores = createStoreReceipts(env, certsFetch([oidc.jwk]), NOW);
  for (const [notificationType, expected] of [[12, "REFUND"], [13, "EXPIRED"], [2, "RENEWAL"], [4, "PURCHASE"]] as const) {
    const data = btoa(JSON.stringify({ version: "1.0", packageName: "com.push.app", subscriptionNotification: { notificationType, purchaseToken: "tok" } }));
    assert.equal((await stores.decodeGoogleNotification({ message: { data } }, "Bearer " + jwt)).notificationType, expected);
  }
  const other = await oidc.sign({ iss: "https://accounts.google.com", aud: "another-service", exp: NOW.getTime() / 1000 + 600 });
  await assert.rejects(stores.decodeGoogleNotification({ message: { data: btoa("{}") } }, "Bearer " + other), /invalid webhook signature/);
});

const signPkcs1 = async (head: JsonObject, body: string, key: CryptoKey): Promise<string> => {
  const data = `${text64(JSON.stringify(head))}.${text64(body)}`;
  return `${data}.${b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(data))))}`;
};
const rsaPair = () => crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const ecPair = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);

test("a store message signed under another algorithm than the store's own is refused, though the signature holds", async () => {
  const pair = await rsaPair();
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = { kty: "RSA", alg: "RS256", use: "sig", kid: "oidc-alg", n: exported.n, e: exported.e };
  const claims = JSON.stringify({ email: PUBSUB_SENDER, email_verified: true, ...pubsubClaims });
  const google = await signPkcs1({ alg: "PS256", kid: "oidc-alg", typ: "JWT" }, claims, pair.privateKey);
  await refusal("Google push token", playHook(refundData, google), envOf({ GOOGLE_OIDC_AUDIENCE: AUDIENCE }), 400, "VALIDATION_ERROR", "invalid webhook signature", certsFetch([jwk]));

  // A chain under the test root whose leaf is an RSA key.
  const [root, mid, leaf] = [await ecPair(), await ecPair(), await rsaPair()];
  const rootDer = await certDer(root.publicKey, root.privateKey, "root", "root", 1, [CA]);
  const midDer = await certDer(mid.publicKey, root.privateKey, "mid", "root", 2, [CA, APPLE_MID]);
  const leafDer = await certDer(leaf.publicKey, mid.privateKey, "leaf", "mid", 3, [APPLE_LEAF]);
  const note = await signPkcs1({ alg: "PS256", x5c: [b64std(leafDer), b64std(midDer)] },
    JSON.stringify({ notificationType: "REFUND", data: { bundleId: BUNDLE_ID } }), leaf.privateKey);
  await refusal("App Store notice", storeHook("/api/v1/billing/webhook/app-store", JSON.stringify({ signedPayload: note })),
    envOf({ APPLE_ROOT_PEM: `-----BEGIN CERTIFICATE-----\n${b64std(rootDer)}\n-----END CERTIFICATE-----` }), 400, "VALIDATION_ERROR", "invalid webhook signature");
});

const offlinePlay: typeof fetch = async (input) => {
  if (String(input).includes("/subscriptionsv2/")) {throw new Error("secret value");}
  return Response.json({ access_token: "a", expires_in: 3600 });
};

test("a linked Google purchase that cannot be read is named in the log", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const env = envOf({ GOOGLE_PLAY_KEY: await serviceAccount("play-offline@push.iam.gserviceaccount.com"), GOOGLE_PLAY_PACKAGE: "com.push.app" });
  assert.equal(await createStoreReceipts(env, offlinePlay, NOW).googleLinkedToken("tok"), undefined);
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /^google linked purchase not read: Error/);
  assert.equal(String(logged.mock.calls[0]?.arguments[0]).includes("secret value"), false);
});
