import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_COMPANY = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const NOW = new Date("2026-11-19T00:00:00.000Z");
const JOB_TOKEN = "job-token";
type Row = Awaited<ReturnType<Deps["query"]>>["rows"][number];

const noRows: Array<Row> = [];
const empty = { rows: noRows, rowCount: 0 };

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const numberOrNull = (value: unknown): number | null => (typeof value === "number" ? value : null);

type Bill = {
  customer_key: string; billing_key_enc: string | null; plan: string | null; period_start: string | null;
  period_end: string | null; next_charge_at: string | null; canceled_at: string | null; failures: number;
};
type Order = {
  company: string; kind: string; plan: string | null; packs: number | null; amount: number; status: string; receipt: string | null;
  paymentKey: string | null; periodStart: string | null; sealedKey: string | null; createdAt: string; checkedAt: string | null;
};
type Ledger = { reference: string; amount: number; krw: number | null; description: string | null };
type Fetched = { url: string; headers: Record<string, string>; body: Row };

const world = {
  bill: null as Bill | null,
  orders: new Map<string, Order>(),
  ledger: [] as Array<Ledger>,
  companyPlan: null as string | null,
  companyPeriod: null as string | null,
  fetched: [] as Array<Fetched>,
  deletedKeys: [] as Array<string>,
  chargeStatus: "DONE",
  confirmStatus: "DONE",
  failSettle: false,
  alerts: [] as Array<{ kind: string; reference: string }>,
  chargeOutage: null as "TIMEOUT" | "SERVER" | "ALREADY_PROCESSED_PAYMENT" | null,
  lookup: "NOT_FOUND",
  stripeCreatedAt: null as string | null,
};

beforeEach(() => {
  resetLimits();
  world.bill = null;
  world.orders.clear();
  world.ledger.length = 0;
  world.companyPlan = null;
  world.companyPeriod = null;
  world.fetched.length = 0;
  world.deletedKeys.length = 0;
  world.chargeStatus = "DONE";
  world.confirmStatus = "DONE";
  world.failSettle = false;
  world.alerts.length = 0;
  world.chargeOutage = null;
  world.lookup = "NOT_FOUND";
  world.stripeCreatedAt = null;
});

const env: CoreEnv = { APP_ENV: "production", PAYMENTS_ENABLED: "1", TOSS_SECRET_KEY: "test_sk_secret", TOKEN_ENCRYPTION_KEY: "test-master", INTERNAL_JOB_TOKEN: JOB_TOKEN };

const rowOf = (rows: Array<Row>) => ({ rows, rowCount: rows.length });

const database = (employer: boolean, role: string | null): Deps["query"] => async (sql, params = []) => {
  // The keys to delete at Toss are covered on a real database in toss-leave-pg.test.ts.
  if (sql.includes("toss_old_keys")) {return empty;}
  if (sql.includes("rate_limits")) {return rowOf([{ hits: 1 }]);}
  if (sql.includes("access_tokens")) {
    return rowOf([{
      id: USER, display_name: "Ada", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null,
      period_ends_at: null, created_at: NOW.toISOString(), token_expires_at: "2099-01-01T00:00:00Z",
      is_employer: employer, company_id: role ? COMPANY : null, company_role: role,
    }]);
  }
  if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return rowOf([{ id: crypto.randomUUID() }]);}
  if (sql.includes("idempotency_keys")) {return empty;}
  if (sql.includes("FOR NO KEY UPDATE")) {return rowOf([{ id: COMPANY }]);}
  if (sql.startsWith("SELECT 1 FROM companies")) {return rowOf([{ one: 1 }]);}
  if (sql.startsWith("SELECT plan, credit_period_start FROM companies")) {return rowOf([{ plan: world.companyPlan, credit_period_start: world.companyPeriod }]);}
  if (sql.startsWith("UPDATE companies SET plan = NULL")) {
    world.companyPlan = null;
    world.companyPeriod = null;
    return empty;
  }
  if (sql.startsWith("UPDATE companies SET plan = $2")) {
    if (world.failSettle) {throw new Error("database went away");}
    world.companyPlan = String(params[1]);
    world.companyPeriod = String(params[2]);
    return empty;
  }
  if (sql.startsWith("INSERT INTO toss_billing")) {
    world.bill ??= { customer_key: String(params[1]), billing_key_enc: null, plan: null, period_start: null, period_end: null, next_charge_at: null, canceled_at: null, failures: 0 };
    return empty;
  }
  // No company here is leaving; toss-leave-pg.test.ts covers those.
  if (sql.includes("FROM toss_billing WHERE billing_key_enc IS NOT NULL")) {
    return rowOf(world.bill?.billing_key_enc && world.bill.plan === null ? [{ company_id: COMPANY, ...world.bill }] : []);
  }
  if (sql.startsWith("UPDATE toss_billing SET billing_key_enc = NULL") && world.bill) {
    world.bill.billing_key_enc = null;
    return empty;
  }
  if (sql.includes("FROM toss_billing WHERE next_charge_at")) {
    const due = world.bill?.plan && world.bill.next_charge_at && world.bill.next_charge_at <= String(params[0]);
    return rowOf(due ? [{ company_id: COMPANY, ...world.bill }] : []);
  }
  if (sql.includes("FROM toss_billing")) {return rowOf(world.bill ? [world.bill] : []);}
  if (sql.startsWith("UPDATE toss_billing SET billing_key_enc = COALESCE") && world.bill) {
    Object.assign(world.bill, {
      billing_key_enc: textOrNull(params[1]) ?? world.bill.billing_key_enc, plan: params[2], period_start: params[3],
      period_end: params[4], next_charge_at: params[4], canceled_at: params[1] === null && sql.includes("canceled_at = CASE WHEN $2::text IS NULL THEN canceled_at") ? world.bill.canceled_at : null, failures: 0,
    });
    return empty;
  }
  if (sql.startsWith("UPDATE toss_billing SET canceled_at") && world.bill) {
    world.bill.canceled_at ??= String(params[1]);
    return empty;
  }
  if (sql.startsWith("UPDATE toss_billing SET failures") && world.bill) {
    world.bill.failures = Number(params[1]);
    return empty;
  }
  if (sql.startsWith("UPDATE toss_billing SET plan = NULL") && world.bill) {
    Object.assign(world.bill, { plan: null, next_charge_at: null, failures: 0 });
    return empty;
  }
  if (sql.startsWith("INSERT INTO toss_orders")) {
    if (!world.orders.has(String(params[0]))) {
      world.orders.set(String(params[0]), {
        company: String(params[1]), kind: String(params[2]), plan: textOrNull(params[3]), packs: numberOrNull(params[4]), amount: Number(params[5]), status: "PENDING",
        receipt: null, paymentKey: null, createdAt: String(params[6]), periodStart: textOrNull(params[7]), sealedKey: textOrNull(params[8]), checkedAt: null,
      });
    }
    return empty;
  }
  if (sql.includes("FROM toss_orders o WHERE status = 'PENDING'")) {
    const stuck = new Set(world.alerts.filter((alert) => alert.kind === "TOSS_STUCK").map((alert) => alert.reference));
    const due = (item: Order) => item.paymentKey !== null || item.createdAt < String(item.kind === "PLAN" ? params[0] : params[1]);
    return rowOf([...world.orders.entries()].filter(([id, item]) => item.status === "PENDING" && due(item) && !stuck.has(id))
      .sort(([, a], [, b]) => (sql.includes("ORDER BY checked_at NULLS FIRST") ? (a.checkedAt ?? "").localeCompare(b.checkedAt ?? "") : 0) || a.createdAt.localeCompare(b.createdAt)).slice(0, Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? Infinity)).map(([id, item]) => ({
        order_id: id, company_id: item.company, kind: item.kind, plan: item.plan, packs: item.packs, amount: item.amount,
        payment_key: item.paymentKey, receipt_url: item.receipt, period_start: item.periodStart, billing_key_enc: item.sealedKey, created_at: item.createdAt,
      })));
  }
  if (sql.includes("payment_key IS NULL AND billing_key_enc IS NOT NULL")) {
    return rowOf([...world.orders.entries()]
      .filter(([, item]) => item.company === params[0] && item.kind === "PLAN" && item.status === "PENDING" && item.paymentKey === null && item.sealedKey !== null)
      .sort(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt)).map(([id, item]) => ({
        order_id: id, company_id: item.company, kind: item.kind, plan: item.plan, amount: item.amount, period_start: item.periodStart, billing_key_enc: item.sealedKey, created_at: item.createdAt,
      })));
  }
  if (sql.startsWith("UPDATE toss_orders SET checked_at")) {
    const item = world.orders.get(String(params[0]));
    if (item) {item.checkedAt = String(params[1]);}
    return empty;
  }
  if (sql.includes("newer.status <> 'FAILED'")) {
    const createdAt = world.orders.get(String(params[1]))?.createdAt ?? "";
    const newer = [...world.orders.values()].some((item) => item.company === params[0] && item.kind === "PLAN" && item.status !== "FAILED" && item.createdAt > createdAt);
    const stripe = sql.includes("c.stripe_subscription_created_at > o.created_at") && world.stripeCreatedAt !== null && world.stripeCreatedAt > createdAt;
    return rowOf(newer || stripe ? [{ one: 1 }] : []);
  }
  if (sql.startsWith("INSERT INTO billing_alerts")) {
    const kind = /'(TOSS_[A-Z]+)'/.exec(sql)?.[1] ?? "";
    if (!world.alerts.some((alert) => alert.kind === kind && alert.reference === String(params[2]))) {world.alerts.push({ kind, reference: String(params[2]) });}
    return empty;
  }
  if (sql.includes("FROM toss_orders")) {
    const order = world.orders.get(String(params[0]));
    return rowOf(order && order.company === params[1] ? [{ kind: order.kind, packs: order.packs, amount: order.amount, status: order.status, receipt_url: order.receipt }] : []);
  }
  if (sql.startsWith("UPDATE toss_orders SET status = 'FAILED'")) {
    const order = world.orders.get(String(params[0]));
    if (order?.status !== "PENDING") {return empty;}
    Object.assign(order, { status: "FAILED", sealedKey: null });
    return { rows: noRows, rowCount: 1 };
  }
  if (sql.startsWith("UPDATE toss_orders SET payment_key")) {
    const order = world.orders.get(String(params[0]));
    if (order?.status === "PENDING") {Object.assign(order, { paymentKey: String(params[1]), receipt: textOrNull(params[2]) });}
    return empty;
  }
  if (sql.startsWith("UPDATE toss_orders SET status = 'DONE'")) {
    const order = world.orders.get(String(params[0]));
    if (order?.status !== "PENDING") {return empty;}
    Object.assign(order, { status: "DONE", paymentKey: String(params[1]), receipt: textOrNull(params[2]), sealedKey: null });
    return { rows: noRows, rowCount: 1 };
  }
  if (sql.includes("INSERT INTO billing_ledger")) {
    const reference = String(params[3]);
    if (world.ledger.some((row) => row.reference === reference)) {return empty;}
    world.ledger.push({ reference, amount: Number(params[2]), krw: sql.includes("amount_krw") ? numberOrNull(params[9]) : null, description: sql.includes("amount_krw") ? textOrNull(params[5]) : null });
    return rowOf([{ id: "ledger" }]);
  }
  if (sql.includes("balance_after")) {return rowOf([{ balance_after: 0 }]);}
  return empty;
};

const snapshot = () => structuredClone({ bill: world.bill, orders: world.orders, ledger: world.ledger, companyPlan: world.companyPlan, companyPeriod: world.companyPeriod });

const rollback: NonNullable<Deps["transaction"]> = async (work) => {
  const saved = snapshot();
  try {
    return await work(database(true, "ADMIN"));
  } catch (error) {
    world.bill = saved.bill;
    world.orders.clear();
    for (const [id, item] of saved.orders) {world.orders.set(id, item);}
    world.ledger.splice(0, world.ledger.length, ...saved.ledger);
    world.companyPlan = saved.companyPlan;
    world.companyPeriod = saved.companyPeriod;
    throw error;
  }
};

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const tossFetch = (): typeof fetch => (async (input, init) => {
  const url = String(input);
  const parsed: unknown = JSON.parse(String(init?.body ?? "{}"));
  const body: Row = isRow(parsed) ? parsed : {};
  if (init?.method === "DELETE") {
    world.deletedKeys.push(url.split("/").at(-1) ?? "");
    return new Response("");
  }
  world.fetched.push({ url, headers: Object.fromEntries(new Headers(init?.headers)), body });
  if (url.endsWith("/v1/billing/authorizations/issue")) {return json({ billingKey: "bk_plain_secret" });}
  if (url.includes("/v1/payments/orders/")) {
    if (world.lookup === "NOT_FOUND") {return json({ code: "NOT_FOUND_PAYMENT" }, 404);}
    return json({ status: world.lookup, paymentKey: "pk_found", receipt: { url: "https://dashboard.tosspayments.com/receipt/3" } });
  }
  if (url.includes("/v1/billing/")) {
    if (world.chargeOutage === "TIMEOUT") {throw new TypeError("fetch failed");}
    if (world.chargeOutage === "SERVER") {return json({ code: "FAILED_INTERNAL_SYSTEM_PROCESSING" }, 500);}
    if (world.chargeOutage === "ALREADY_PROCESSED_PAYMENT") {return json({ code: "ALREADY_PROCESSED_PAYMENT" }, 400);}
    if (world.chargeStatus === "DECLINED") {return json({ code: "REJECT_CARD_PAYMENT", message: "no" }, 400);}
    return json({ status: world.chargeStatus, paymentKey: "pk_charge", receipt: { url: "https://dashboard.tosspayments.com/receipt/1" } });
  }
  if (world.confirmStatus === "DECLINED") {return json({ code: "REJECT_CARD_PAYMENT" }, 400);}
  return json({ status: world.confirmStatus, paymentKey: body.paymentKey, receipt: { url: "https://dashboard.tosspayments.com/receipt/2" } });
});

const call = async (path: string, body: unknown, options: { employer?: boolean; role?: string | null; key?: string; env?: CoreEnv } = {}): Promise<Response> => {
  const employer = options.employer ?? true;
  const role = options.role === undefined ? "ADMIN" : options.role;
  return handle(new Request("https://core.example" + path, {
    method: "POST",
    headers: { authorization: "Bearer secret-token", "content-type": "application/json", "idempotency-key": options.key ?? crypto.randomUUID() },
    body: JSON.stringify(body),
  }), options.env ?? env, { query: database(employer, role), transaction: rollback, now: () => NOW, fetch: tossFetch() });
};

const dataOf = async (res: Response): Promise<Row> => {
  const body: { data: Row } = await res.json();
  return body.data;
};
const codeOf = async (res: Response): Promise<string> => {
  const body: { error: { code: string } } = await res.json();
  return body.error.code;
};

const readStatus = async () => dataOf(await handle(new Request("https://core.example/api/v1/billing", { headers: { authorization: "Bearer secret-token" } }),
  env, { query: database(true, "ADMIN"), now: () => NOW }));

const subscribe = async (planId = "PRO"): Promise<string> => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId }));
  const customerKey = String(auth.customerKey);
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "auth_1", customerKey, planId });
  assert.equal(res.status, 200);
  return customerKey;
};

const renew = (at: Date, token = JOB_TOKEN): Promise<Response> => handle(new Request("https://core.example/api/v1/internal/billing/toss-renew", {
  method: "POST", headers: { authorization: `Bearer ${token}` },
}), env, { query: database(true, "ADMIN"), transaction: rollback, now: () => at, fetch: tossFetch() });

test("billing-auth returns a stable customerKey and the plan price without charging", async () => {
  const first = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  const second = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "ULTRA" }));
  assert.equal(first.amount, 140_000);
  assert.equal(first.orderName, "Pro 월 구독");
  assert.equal(second.amount, 280_000);
  assert.equal(first.customerKey, second.customerKey);
  assert.equal(world.fetched.length, 0);
});

test("toss endpoints refuse members, personal accounts and closed payments", async () => {
  assert.equal((await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }, { role: "MEMBER" })).status, 403);
  assert.equal((await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }, { employer: false, role: null })).status, 403);
  assert.equal((await call("/api/v1/billing/toss/topup", { packs: 1 }, { role: "MEMBER" })).status, 403);
  assert.equal((await call("/api/v1/billing/toss/cancel", {}, { role: "MEMBER" })).status, 403);
  const closed = await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }, { env: { ...env, PAYMENTS_ENABLED: "0" } });
  assert.equal(closed.status, 503);
  assert.equal(await codeOf(closed), "PAYMENTS_DISABLED");
  assert.equal((await call("/api/v1/billing/toss/billing-auth", { planId: "FREE" })).status, 400);
});

test("billing-confirm issues the key, charges the first month, grants credits and encrypts the key", async () => {
  const customerKey = await subscribe("PRO");
  assert.equal(world.fetched[0]?.url, "https://api.tosspayments.com/v1/billing/authorizations/issue");
  assert.equal(world.fetched[0]?.headers.authorization, "Basic " + btoa("test_sk_secret:"));
  const charge = world.fetched[1];
  assert.equal(charge?.url, "https://api.tosspayments.com/v1/billing/bk_plain_secret");
  assert.equal(charge?.body.amount, 140_000);
  assert.equal(charge?.body.customerKey, customerKey);
  assert.match(String(charge?.headers["idempotency-key"]), /^toss-first-/);
  assert.equal(world.bill?.plan, "PRO");
  assert.equal(world.bill?.period_end, "2026-12-19T00:00:00.000Z");
  assert.equal(world.bill?.next_charge_at, "2026-12-19T00:00:00.000Z");
  assert.ok(world.bill?.billing_key_enc);
  assert.ok(!world.bill?.billing_key_enc?.includes("bk_plain_secret"));
  assert.equal(world.companyPlan, "PRO");
  const payment = world.ledger.find((row) => row.krw === 140_000);
  assert.equal(payment?.description, "Pro 월 구독");
  assert.equal(payment?.amount, 0);
  const grants = world.ledger.filter((row) => row.reference.startsWith("period:toss-" + COMPANY));
  assert.equal(grants.reduce((sum, row) => sum + row.amount, 0), 90_000_000);
});

test("billing-confirm returns plan, amount and receipt", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "BASIC" }));
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "BASIC" });
  assert.deepEqual(await dataOf(res), { plan: "BASIC", amount: 29_000, receiptUrl: "https://dashboard.tosspayments.com/receipt/1" });
});

test("billing-confirm rejects another company's customerKey before calling Toss", async () => {
  await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" });
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: OTHER_COMPANY, planId: "PRO" });
  assert.equal(res.status, 403);
  assert.equal(world.fetched.length, 0);
  assert.equal(world.bill?.plan, null);
});

test("billing-confirm before billing-auth is a conflict", async () => {
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: OTHER_COMPANY, planId: "PRO" });
  assert.equal(res.status, 409);
});

test("a declined first charge sets no plan and grants nothing", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeStatus = "DECLINED";
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(res.status, 402);
  assert.equal(await codeOf(res), "PAYMENT_FAILED");
  assert.equal(world.bill?.plan, null);
  assert.equal(world.companyPlan, null);
  assert.equal(world.ledger.length, 0);
  assert.deepEqual([...world.orders.values()].map((order) => order.status), ["FAILED"]);
});

test("changing plan charges the new plan at once and restarts the period", async () => {
  await subscribe("BASIC");
  await subscribe("ULTRA");
  assert.equal(world.bill?.plan, "ULTRA");
  const charges = world.fetched.filter((item) => item.url.includes("/v1/billing/bk_"));
  assert.deepEqual(charges.map((item) => item.body.amount), [29_000, 280_000]);
});

test("topup creates a pending order priced by the server", async () => {
  const res = await call("/api/v1/billing/toss/topup", { packs: 3 });
  const body = await dataOf(res);
  assert.equal(body.amount, 42_000);
  assert.equal(body.orderName, "크레딧 3팩");
  assert.ok(body.customerKey);
  assert.equal(world.orders.get(String(body.orderId))?.status, "PENDING");
  for (const packs of [0, 21, 1.5, "2"]) {assert.equal((await call("/api/v1/billing/toss/topup", { packs })).status, 400);}
});

const order = async (packs = 2): Promise<{ orderId: string; amount: number }> => {
  const body = await dataOf(await call("/api/v1/billing/toss/topup", { packs }));
  return { orderId: String(body.orderId), amount: Number(body.amount) };
};

test("topup-confirm confirms with Toss and grants the pack credits once per order", async () => {
  const { orderId, amount } = await order(2);
  const first = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk_1", orderId, amount });
  assert.deepEqual(await dataOf(first), { creditsAdded: 3000, receiptUrl: "https://dashboard.tosspayments.com/receipt/2" });
  const confirmCall = world.fetched.find((item) => item.url.endsWith("/v1/payments/confirm"));
  assert.deepEqual(confirmCall?.body, { paymentKey: "pk_1", orderId, amount: 28_000 });
  const second = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk_1", orderId, amount });
  assert.deepEqual(await dataOf(second), { creditsAdded: 3000, receiptUrl: "https://dashboard.tosspayments.com/receipt/2" });
  assert.equal(world.fetched.filter((item) => item.url.endsWith("/v1/payments/confirm")).length, 1);
  const rows = world.ledger.filter((row) => row.reference === orderId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.amount, 3000 * 6000);
  assert.equal(rows[0]?.krw, 28_000);
  assert.equal(rows[0]?.description, "크레딧 구매");
});

test("topup-confirm refuses a wrong amount, a foreign order and a declined payment", async () => {
  const { orderId, amount } = await order(1);
  const mismatch = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk", orderId, amount: amount - 1 });
  assert.equal(mismatch.status, 400);
  assert.equal(world.fetched.length, 0);
  const foreign = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk", orderId: crypto.randomUUID(), amount });
  assert.equal(foreign.status, 404);
  world.confirmStatus = "DECLINED";
  const declined = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk", orderId, amount });
  assert.equal(declined.status, 402);
  assert.equal(world.ledger.length, 0);
});

test("cancel marks the subscription canceled and keeps the plan", async () => {
  assert.equal((await call("/api/v1/billing/toss/cancel", {})).status, 409);
  await subscribe("PRO");
  const res = await call("/api/v1/billing/toss/cancel", {});
  assert.equal(res.status, 204);
  assert.equal(world.bill?.canceled_at, NOW.toISOString());
  assert.equal(world.companyPlan, "PRO");
});

test("status shows the toss provider, prices, renewal date and cancel flag", async () => {
  await subscribe("PRO");
  const active = await readStatus();
  assert.equal(active.provider, "toss");
  assert.equal(active.currency, "KRW");
  assert.deepEqual(active.prices, { BASIC: 29_000, PRO: 140_000, ULTRA: 280_000, pack: 14_000 });
  assert.equal(active.renewsAt, "2026-12-19T00:00:00Z");
  assert.equal(active.canceled, false);
  assert.equal(active.source, "TOSS");
  await call("/api/v1/billing/toss/cancel", {});
  const canceled = await readStatus();
  assert.equal(canceled.renewsAt, null);
  assert.equal(canceled.canceled, true);
});

const LATER = new Date("2026-12-19T00:30:00.000Z");

test("renewal charges a due company, extends the period and grants the monthly credits", async () => {
  await subscribe("PRO");
  const before = world.ledger.length;
  const res = await renew(LATER);
  assert.deepEqual(await dataOf(res), { renewed: 1, failed: 0, dropped: 0 });
  const charges = world.fetched.filter((item) => item.url.includes("/v1/billing/bk_"));
  assert.equal(charges.length, 2);
  assert.match(String(charges[1]?.headers["idempotency-key"]), new RegExp(`^toss-renew:${COMPANY}:`));
  assert.equal(world.bill?.period_start, "2026-12-19T00:00:00.000Z");
  assert.equal(world.bill?.period_end, "2027-01-19T00:00:00.000Z");
  assert.equal(world.bill?.next_charge_at, "2027-01-19T00:00:00.000Z");
  assert.ok(world.ledger.length > before);
  const renewalGrants = world.ledger.filter((row) => row.reference.startsWith(`period:toss-${COMPANY}:${Date.parse("2026-12-19T00:00:00Z") / 1000}`));
  assert.equal(renewalGrants.reduce((sum, row) => sum + row.amount, 0), 90_000_000);
  const again = await renew(LATER);
  assert.deepEqual(await dataOf(again), { renewed: 0, failed: 0, dropped: 0 });
});

test("renewal does nothing before the period ends", async () => {
  await subscribe("PRO");
  const res = await renew(new Date("2026-12-18T00:00:00.000Z"));
  assert.deepEqual(await dataOf(res), { renewed: 0, failed: 0, dropped: 0 });
});

test("a failed renewal retries on the next run and drops the plan after three failures", async () => {
  await subscribe("PRO");
  world.chargeStatus = "DECLINED";
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 1, dropped: 0 });
  assert.equal(world.bill?.failures, 1);
  assert.equal(world.companyPlan, "PRO");
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 1, dropped: 0 });
  assert.equal(world.bill?.failures, 2);
  const keys = world.fetched.filter((item) => item.url.includes("/v1/billing/bk_")).map((item) => item.headers["idempotency-key"]);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 0, dropped: 1 });
  assert.equal(world.companyPlan, null);
  assert.equal(world.bill?.plan, null);
  assert.equal(world.bill?.billing_key_enc, null);
});

test("a canceled subscription loses its plan at the period end without a charge", async () => {
  await subscribe("PRO");
  await call("/api/v1/billing/toss/cancel", {});
  const chargesBefore = world.fetched.length;
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 0, dropped: 1 });
  assert.equal(world.fetched.length, chargesBefore);
  assert.equal(world.companyPlan, null);
  assert.equal(world.bill?.next_charge_at, null);
  assert.deepEqual(world.deletedKeys, ["bk_plain_secret"]);
  assert.equal(world.bill?.billing_key_enc, null);
});

test("the renewal job needs the internal token", async () => {
  assert.equal((await renew(LATER, "wrong")).status, 401);
});

test("a paid first charge whose settle fails is settled once by the renewal job", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.failSettle = true;
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(res.status, 500);
  assert.equal(world.bill?.plan, null);
  assert.equal(world.ledger.length, 0);
  const [stuck] = [...world.orders.values()];
  assert.equal(stuck?.status, "PENDING");
  assert.equal(stuck?.paymentKey, "pk_charge");
  world.failSettle = false;
  assert.deepEqual(await dataOf(await renew(NOW)), { renewed: 0, failed: 0, dropped: 0 });
  assert.equal(stuck?.status, "DONE");
  assert.equal(stuck?.sealedKey, null);
  assert.equal(world.bill?.plan, "PRO");
  assert.equal(world.bill?.period_start, NOW.toISOString());
  assert.equal(world.bill?.next_charge_at, "2026-12-19T00:00:00.000Z");
  assert.ok(world.bill?.billing_key_enc);
  assert.equal(world.companyPlan, "PRO");
  const ledgerSize = world.ledger.length;
  assert.equal(world.ledger.filter((row) => row.krw === 140_000).length, 1);
  await renew(NOW);
  assert.equal(world.ledger.length, ledgerSize);
  assert.equal(world.fetched.filter((item) => item.url.includes("/v1/billing/bk_")).length, 1);
});

test("a stuck plan order settled after a newer plan does not overwrite it and raises a refund alert", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "ULTRA" }));
  world.failSettle = true;
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "ULTRA" });
  const [stuckId] = [...world.orders.keys()];
  const stuck = world.orders.get(stuckId);
  assert.ok(stuck);
  stuck.createdAt = new Date(NOW.getTime() - 60_000).toISOString();
  world.failSettle = false;
  await subscribe("PRO");
  const ledgerSize = world.ledger.length;
  assert.deepEqual(await dataOf(await renew(NOW)), { renewed: 0, failed: 0, dropped: 0 });
  assert.equal(stuck.status, "DONE");
  assert.equal(stuck.sealedKey, null);
  assert.equal(world.companyPlan, "PRO");
  assert.equal(world.bill?.plan, "PRO");
  assert.equal(world.ledger.length, ledgerSize);
  assert.deepEqual(world.alerts, [{ kind: "TOSS_SUPERSEDED", reference: stuckId }]);
  await renew(NOW);
  assert.equal(world.alerts.length, 1);
});

test("a paid top-up whose settle fails is credited once by the renewal job", async () => {
  const { orderId, amount } = await order(2);
  const paid = world.orders.get(orderId);
  assert.ok(paid);
  paid.paymentKey = "pk_paid";
  await renew(NOW);
  assert.equal(paid.status, "DONE");
  await renew(NOW);
  assert.deepEqual(world.ledger.filter((row) => row.reference === orderId).map((row) => [row.amount, row.krw]), [[3000 * 6000, amount]]);
  const again = await call("/api/v1/billing/toss/topup-confirm", { paymentKey: "pk_paid", orderId, amount });
  assert.equal(again.status, 200);
  assert.equal(world.fetched.length, 0);
});

const minutesAfter = (at: Date, minutes: number): Date => new Date(at.getTime() + minutes * 60_000);
const chargeKeys = () => world.fetched.filter((item) => item.url.includes("/v1/billing/bk_")).map((item) => item.headers["idempotency-key"]);
const lookups = () => world.fetched.filter((item) => item.url.includes("/v1/payments/orders/"));

test("a renewal whose charge timed out is retried under the same key and settled once by the lookup", async () => {
  await subscribe("PRO");
  world.chargeOutage = "SERVER";
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 1, dropped: 0 });
  assert.equal(world.bill?.failures, 0);
  assert.equal(world.bill?.period_end, "2026-12-19T00:00:00.000Z");
  world.chargeOutage = "TIMEOUT";
  await renew(minutesAfter(LATER, 5));
  assert.equal(lookups().length, 0);
  const renewalKeys = chargeKeys().slice(1);
  assert.equal(renewalKeys.length, 2);
  assert.equal(new Set(renewalKeys).size, 1);
  world.lookup = "DONE";
  assert.deepEqual(await dataOf(await renew(minutesAfter(LATER, 15))), { renewed: 0, failed: 0, dropped: 0 });
  assert.equal(chargeKeys().length, 3);
  assert.equal(world.bill?.period_end, "2027-01-19T00:00:00.000Z");
  assert.equal(world.bill?.failures, 0);
  assert.equal([...world.orders.values()].filter((item) => item.status === "DONE").length, 2);
  assert.equal(world.ledger.filter((row) => row.krw === 140_000).length, 2);
});

test("a late-settled renewal keeps a cancel made meanwhile and charges no further month", async () => {
  await subscribe("PRO");
  world.chargeOutage = "TIMEOUT";
  await renew(LATER);
  await call("/api/v1/billing/toss/cancel", {});
  world.chargeOutage = null;
  world.lookup = "DONE";
  await renew(minutesAfter(LATER, 15));
  assert.equal(world.bill?.period_end, "2027-01-19T00:00:00.000Z");
  assert.ok(world.bill?.canceled_at);
  assert.equal(world.companyPlan, "PRO");
  const charges = chargeKeys().length;
  assert.deepEqual(await dataOf(await renew(new Date("2027-01-19T00:30:00.000Z"))), { renewed: 0, failed: 0, dropped: 1 });
  assert.equal(chargeKeys().length, charges);
  assert.equal(world.companyPlan, null);
});

test("a renewal Toss never received is failed by the lookup and charged again under a new key", async () => {
  await subscribe("PRO");
  world.chargeOutage = "TIMEOUT";
  await renew(LATER);
  const [first, timedOut] = [...world.orders.values()];
  world.chargeOutage = null;
  assert.deepEqual(await dataOf(await renew(minutesAfter(LATER, 15))), { renewed: 1, failed: 0, dropped: 0 });
  assert.equal(first?.status, "DONE");
  assert.equal(timedOut?.status, "FAILED");
  const renewalKeys = chargeKeys().slice(1);
  assert.equal(new Set(renewalKeys).size, 2);
  assert.equal(world.bill?.period_end, "2027-01-19T00:00:00.000Z");
});

test("a first charge that timed out answers a provider error, then the lookup activates the plan", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "TIMEOUT";
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(res.status, 502);
  assert.equal(await codeOf(res), "PROVIDER_ERROR");
  const [pending] = [...world.orders.values()];
  assert.equal(pending?.status, "PENDING");
  assert.ok(pending?.sealedKey);
  world.chargeOutage = null;
  const retry = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(retry.status, 200);
  assert.equal(world.orders.size, 1);
  assert.equal(new Set(chargeKeys()).size, 1);
});

test("a first charge left pending is activated by the lookup when Toss has it", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "SERVER";
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  world.lookup = "DONE";
  await renew(minutesAfter(NOW, 5));
  assert.equal(world.bill?.plan, null);
  await renew(minutesAfter(NOW, 15));
  const [settled] = [...world.orders.values()];
  assert.equal(settled?.status, "DONE");
  assert.equal(settled?.paymentKey, "pk_found");
  assert.equal(world.bill?.plan, "PRO");
  assert.ok(world.bill?.billing_key_enc);
  assert.equal(world.companyPlan, "PRO");
});

test("a first charge Toss never received is failed by the lookup and drops its billing key", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "TIMEOUT";
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  await renew(minutesAfter(NOW, 15));
  const [failed] = [...world.orders.values()];
  assert.equal(failed?.status, "FAILED");
  assert.equal(failed?.sealedKey, null);
  assert.equal(world.bill?.plan, null);
  assert.equal(world.bill?.failures, 0);
});

test("an order that cannot settle for a day raises one alert and leaves the batch", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.failSettle = true;
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  const [stuckId] = [...world.orders.keys()];
  await renew(minutesAfter(NOW, 60));
  assert.deepEqual(world.alerts, []);
  await renew(minutesAfter(NOW, 25 * 60));
  assert.deepEqual(world.alerts, [{ kind: "TOSS_STUCK", reference: stuckId }]);
  world.failSettle = false;
  await renew(minutesAfter(NOW, 26 * 60));
  assert.equal(world.orders.get(String(stuckId))?.status, "PENDING");
  assert.equal(world.bill?.plan, null);
});

test("a stuck plan order paid before a Stripe subscription started is superseded, not activated", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.failSettle = true;
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  const [stuckId] = [...world.orders.keys()];
  world.failSettle = false;
  world.stripeCreatedAt = minutesAfter(NOW, 1).toISOString();
  await renew(minutesAfter(NOW, 2));
  assert.equal(world.orders.get(String(stuckId))?.status, "DONE");
  assert.equal(world.bill?.plan, null);
  assert.equal(world.companyPlan, null);
  assert.deepEqual(world.alerts, [{ kind: "TOSS_SUPERSEDED", reference: stuckId }]);
});

const issues = () => world.fetched.filter((item) => item.url.endsWith("/v1/billing/authorizations/issue"));
const krwRows = (krw: number) => world.ledger.filter((row) => row.krw === krw);

test("two paid first charges left pending settle as one active plan and one refund alert", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "BASIC" }));
  world.failSettle = true;
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "BASIC" });
  const [olderId] = [...world.orders.keys()];
  const older = world.orders.get(String(olderId));
  assert.ok(older);
  older.createdAt = new Date(NOW.getTime() - 60_000).toISOString();
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "b", customerKey: auth.customerKey, planId: "ULTRA" });
  assert.deepEqual([...world.orders.values()].map((item) => [item.status, item.paymentKey]), [["PENDING", "pk_charge"], ["PENDING", "pk_charge"]]);
  world.failSettle = false;
  await renew(NOW);
  await renew(NOW);
  assert.equal(world.bill?.plan, "ULTRA");
  assert.equal(world.companyPlan, "ULTRA");
  assert.deepEqual([...world.orders.values()].map((item) => item.status), ["DONE", "DONE"]);
  assert.deepEqual(world.alerts, [{ kind: "TOSS_SUPERSEDED", reference: olderId }]);
  assert.equal(krwRows(29_000).length, 0);
  assert.equal(krwRows(280_000).length, 1);
});

test("a paid older first charge never activates over a newer one still pending", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "BASIC" }));
  world.chargeOutage = "TIMEOUT";
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "BASIC" });
  const [olderId] = [...world.orders.keys()];
  const older = world.orders.get(String(olderId));
  assert.ok(older);
  older.createdAt = new Date(NOW.getTime() - 20 * 60_000).toISOString();
  world.orders.set(crypto.randomUUID(), { ...older, plan: "ULTRA", amount: 280_000, createdAt: NOW.toISOString(), checkedAt: null });
  world.chargeOutage = null;
  world.lookup = "DONE";
  await renew(NOW);
  assert.equal(older.status, "DONE");
  assert.equal(world.bill?.plan, null);
  assert.deepEqual(world.alerts, [{ kind: "TOSS_SUPERSEDED", reference: olderId }]);
  await renew(minutesAfter(NOW, 15));
  assert.equal(world.bill?.plan, "ULTRA");
  assert.equal(world.alerts.length, 1);
  assert.equal(krwRows(29_000).length, 0);
});

test("billing-confirm settles an earlier attempt Toss reports paid instead of charging again", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "TIMEOUT";
  const first = await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(first.status, 502);
  assert.equal(lookups().length, 1);
  world.chargeOutage = null;
  world.lookup = "DONE";
  const retry = await call("/api/v1/billing/toss/billing-confirm", { authKey: "b", customerKey: auth.customerKey, planId: "BASIC" });
  assert.deepEqual(await dataOf(retry), { plan: "PRO", amount: 140_000, receiptUrl: "https://dashboard.tosspayments.com/receipt/3" });
  assert.equal(chargeKeys().length, 1);
  assert.equal(issues().length, 1);
  assert.equal(world.orders.size, 1);
  assert.equal(world.bill?.plan, "PRO");
  assert.ok(world.bill?.billing_key_enc);
  assert.equal(krwRows(140_000).length, 1);
});

test("billing-confirm answers 409 while an earlier attempt is still open at Toss", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "TIMEOUT";
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  world.chargeOutage = null;
  world.lookup = "IN_PROGRESS";
  const busy = await call("/api/v1/billing/toss/billing-confirm", { authKey: "b", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(busy.status, 409);
  assert.equal(await codeOf(busy), "PAYMENT_IN_PROGRESS");
  world.lookup = "NOT_FOUND";
  const young = await call("/api/v1/billing/toss/billing-confirm", { authKey: "b", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(await codeOf(young), "PAYMENT_IN_PROGRESS");
  assert.equal(issues().length, 1);
  assert.equal(world.bill?.plan, null);
});

test("billing-confirm fails an earlier attempt Toss never received and charges the new card", async () => {
  const auth = await dataOf(await call("/api/v1/billing/toss/billing-auth", { planId: "PRO" }));
  world.chargeOutage = "TIMEOUT";
  await call("/api/v1/billing/toss/billing-confirm", { authKey: "a", customerKey: auth.customerKey, planId: "PRO" });
  const [earlier] = [...world.orders.values()];
  assert.ok(earlier);
  earlier.createdAt = new Date(NOW.getTime() - 5 * 60_000).toISOString();
  world.chargeOutage = null;
  const res = await call("/api/v1/billing/toss/billing-confirm", { authKey: "b", customerKey: auth.customerKey, planId: "PRO" });
  assert.equal(res.status, 200);
  assert.equal(earlier.status, "FAILED");
  assert.equal(earlier.sealedKey, null);
  assert.equal(world.bill?.plan, "PRO");
  assert.equal(krwRows(140_000).length, 1);
});

test("a renewal answered ALREADY_PROCESSED_PAYMENT stays pending and the lookup settles it once", async () => {
  await subscribe("PRO");
  world.chargeOutage = "ALREADY_PROCESSED_PAYMENT";
  assert.deepEqual(await dataOf(await renew(LATER)), { renewed: 0, failed: 1, dropped: 0 });
  const renewal = [...world.orders.values()][1];
  assert.equal(renewal?.status, "PENDING");
  assert.equal(world.bill?.failures, 0);
  assert.equal(world.bill?.period_end, "2026-12-19T00:00:00.000Z");
  world.lookup = "DONE";
  await renew(minutesAfter(LATER, 15));
  await renew(minutesAfter(LATER, 30));
  assert.equal(renewal?.status, "DONE");
  assert.equal(world.bill?.period_end, "2027-01-19T00:00:00.000Z");
  assert.equal(krwRows(140_000).length, 2);
});

const seedTopup = (createdAt: Date, paymentKey: string | null = null): string => {
  const id = crypto.randomUUID();
  world.orders.set(id, {
    company: COMPANY, kind: "TOPUP", plan: null, packs: 1, amount: 14_000, status: "PENDING", receipt: null,
    paymentKey, periodStart: null, sealedKey: null, createdAt: createdAt.toISOString(), checkedAt: null,
  });
  return id;
};

test("sixty stale open orders do not block a newer paid order and each raises one alert", async () => {
  world.lookup = "IN_PROGRESS";
  const stale = Array.from({ length: 60 }, (_, index) => seedTopup(new Date(NOW.getTime() - 48 * 3_600_000 + index * 1000)));
  const paid = seedTopup(minutesAfter(NOW, -5), "pk_paid");
  await renew(NOW);
  await renew(NOW);
  assert.equal(world.orders.get(paid)?.status, "DONE");
  assert.equal(world.ledger.filter((row) => row.reference === paid).length, 1);
  const lookedUp = lookups().length;
  await renew(NOW);
  assert.equal(lookups().length, lookedUp);
  assert.deepEqual(world.alerts.map((alert) => alert.kind), Array.from({ length: 60 }, () => "TOSS_STUCK"));
  assert.deepEqual(new Set(world.alerts.map((alert) => alert.reference)), new Set(stale));
});

test("open orders younger than a day rotate through the batch instead of starving a newer paid order", async () => {
  world.lookup = "IN_PROGRESS";
  for (let index = 0; index < 60; index += 1) {seedTopup(new Date(NOW.getTime() - 2 * 3_600_000 + index * 1000));}
  const paid = seedTopup(minutesAfter(NOW, -5), "pk_paid");
  await renew(NOW);
  await renew(minutesAfter(NOW, 1));
  assert.equal(world.orders.get(paid)?.status, "DONE");
  assert.deepEqual(world.alerts, []);
});

test("an abandoned top-up Toss still holds as READY is failed after an hour", async () => {
  world.lookup = "READY";
  const abandoned = seedTopup(minutesAfter(NOW, -61));
  const fresh = seedTopup(minutesAfter(NOW, -30));
  await renew(NOW);
  assert.equal(world.orders.get(abandoned)?.status, "FAILED");
  assert.equal(world.orders.get(fresh)?.status, "PENDING");
  assert.equal(world.ledger.length, 0);
});
