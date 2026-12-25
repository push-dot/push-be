import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = new Date("2026-10-21T00:00:00.000Z");

type Row = Awaited<ReturnType<Query>>["rows"][number];
type Call = { sql: string; params: Array<unknown> };
type Body = { data: Row & Array<Row>; page?: { nextCursor: string | null; hasMore: boolean }; error?: { code: string; details: unknown } };

const envOf = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production", PAYMENTS_ENABLED: "1", ...extra,
});

const noFetch: typeof fetch = async () => { throw new Error("must not call a provider"); };

const rows = (r: Array<Row>) => ({ rows: r, rowCount: r.length });

type Who = { employer?: boolean; role?: string | null };

function world(who: Who = {}, reply: (sql: string, params: Array<unknown>) => Array<Row> | undefined = () => undefined) {
  const seen: Array<Call> = [];
  const query: Query = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("access_tokens")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "ACTIVE", stripe_customer_id: null,
        period_ends_at: null, created_at: NOW.toISOString(), token_expires_at: "2099-01-01T00:00:00Z", is_employer: who.employer ?? false,
        company_id: who.role === undefined || who.role === null ? null : COMPANY, company_role: who.role ?? null }]);
    }
    if (sql.startsWith("INSERT INTO idempotency_keys")) {return rows([{ id: "idem" }]);}
    return rows(reply(sql, params) ?? []);
  };
  return { seen, query };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const request = (method: string, path: string, body?: unknown) => new Request(`https://core.example${path}`, {
  method,
  headers: { authorization: "Bearer t", "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const read = async (res: Response) => {
  const body: Body = await res.json();
  return { status: res.status, body };
};

beforeEach(() => resetLimits());

const ledgerRows = [
  { id: "f1000000-0000-4000-8000-000000000003", type: "PURCHASE", amount_micro_credits: "5000", balance_after: "9000", reference_id: "cs_1", created_at: "2026-10-03T00:00:00Z" },
  { id: "f1000000-0000-4000-8000-000000000002", type: "USAGE", amount_micro_credits: -100, balance_after: 4000, reference_id: null, created_at: "2026-10-02T00:00:00Z" },
  { id: "f1000000-0000-4000-8000-000000000001", type: "GRANT", amount_micro_credits: 4100, balance_after: 4100, reference_id: "monthly:2026-10", created_at: "2026-10-01T00:00:00Z" },
];

test("billing ledger: personal ledger is scoped to the caller and paginated", async () => {
  const w = world({}, (sql, params) => sql.includes("FROM billing_ledger") ? ledgerRows.slice(0, Number(params.at(-1))) : undefined);
  const first = await read(await handle(request("GET", "/api/v1/billing/ledger?limit=2"), envOf(), { query: w.query, now: () => NOW }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.data, [
    { id: "f1000000-0000-4000-8000-000000000003", type: "PURCHASE", amountMicroCredits: 5000, balanceAfter: 9000, referenceId: "cs_1", createdAt: "2026-10-03T00:00:00Z", description: null, amountUsd: null, receiptUrl: null },
    { id: "f1000000-0000-4000-8000-000000000002", type: "USAGE", amountMicroCredits: -100, balanceAfter: 4000, referenceId: null, createdAt: "2026-10-02T00:00:00Z", description: null, amountUsd: null, receiptUrl: null },
  ]);
  assert.equal(first.body.page?.hasMore, true);
  const sql = w.seen.at(-1)!;
  assert.match(sql.sql, /WHERE user_id = \$1 ORDER BY seq DESC LIMIT \$2$/);
  assert.deepEqual(sql.params, [USER, 3]);

  await handle(request("GET", `/api/v1/billing/ledger?cursor=${first.body.page.nextCursor}`), envOf(), { query: w.query, now: () => NOW });
  assert.match(w.seen.at(-1)!.sql, /WHERE user_id = \$1 AND seq < \(SELECT seq FROM billing_ledger WHERE id = \$2\)/);
  assert.deepEqual(w.seen.at(-1)!.params, [USER, "f1000000-0000-4000-8000-000000000002", 51]);
});

test("billing ledger: employer ledger reads the company rows only; no company is 404", async () => {
  const w = world({ employer: true, role: "MEMBER" });
  const res = await read(await handle(request("GET", "/api/v1/billing/ledger"), envOf(), { query: w.query, now: () => NOW }));
  assert.equal(res.status, 200);
  assert.match(w.seen.at(-1)!.sql, /WHERE company_id = \$1 AND user_id IS NULL ORDER BY/);
  assert.equal(w.seen.at(-1)!.params[0], COMPANY);
  resetLimits();
  const lost = await read(await handle(request("GET", "/api/v1/billing/ledger"), envOf(), { query: world({ employer: true, role: null }).query, now: () => NOW }));
  assert.equal(lost.status, 404);
});

test("payments stay closed unless PAYMENTS_ENABLED is 1, and nothing reaches a provider or the ledger", async () => {
  const paths = [
    ["/api/v1/billing/toss/topup", { packs: 1 }],
    ["/api/v1/billing/iap/verify", { platform: "ios", productId: "push.credits.topup", transactionId: "t1", receipt: "r" }],
  ] as const;
  for (const flag of [undefined, "0", "true"]) {
    for (const [path, body] of paths) {
      resetLimits();
      const w = world({ employer: path.endsWith("topup"), role: path.endsWith("topup") ? "owner" : null });
      const res = await read(await handle(request("POST", path, body), envOf({ PAYMENTS_ENABLED: flag }),
        { query: w.query, now: () => NOW, fetch: noFetch }));
      assert.equal(res.status, 503, `${path} with ${flag}`);
      assert.equal(res.body.error?.code, "PAYMENTS_DISABLED");
      assert.ok(!w.seen.some((call) => /billing_ledger|UPDATE users|UPDATE companies/.test(call.sql)), path);
    }
  }
  for (const [flag, shown] of [[undefined, false], ["true", false], ["1", true]] as const) {
    resetLimits();
    const status = await read(await handle(request("GET", "/api/v1/billing"), envOf({ PAYMENTS_ENABLED: flag }),
      { query: world().query, now: () => NOW, fetch: noFetch }));
    assert.equal(status.status, 200);
    assert.equal(status.body.data.paymentsEnabled, shown, String(flag));
  }
  for (const [path, body] of paths) {
    resetLimits();
    const open = await read(await handle(request("POST", path, body), envOf(),
      { query: world({ employer: path.endsWith("topup"), role: "owner" }).query, now: () => NOW, fetch: async () => json({}) }));
    assert.notEqual(open.body.error?.code, "PAYMENTS_DISABLED", path);
  }
});

test("the balance still shows while a webhook holds the owner row, and another database error does not pass", async () => {
  for (const [error, status] of [[Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }), 200], [new Error("boom"), 500]] as const) {
    resetLimits();
    const w = world({}, (sql) => sql.startsWith("SELECT balance_after FROM billing_ledger") ? [{ balance_after: 5000 }] : undefined);
    let tried = 0;
    const res = await read(await handle(request("GET", "/api/v1/billing"), envOf(),
      { query: w.query, now: () => NOW, transaction: async () => { tried += 1; throw error; } }));
    assert.equal(tried, 1);
    assert.equal(res.status, status);
    if (status === 200) {assert.equal(res.body.data.balanceMicroCredits, 5000);}
  }
});
