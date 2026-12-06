import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import type { Query, Row } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { resetLimits } from "../src/ratelimit.ts";

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

const USER = "12345678-1234-5678-1234-567812345678";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = new Date("2026-11-09T00:00:00.000Z");
const RECEIPT = "https://invoice.stripe.com/i/acct_1USKFA0iRL0sMmzn/test_receipt?s=ap";

const envOf = (extra: Partial<CoreEnv> = {}): CoreEnv => ({ APP_ENV: "production", PAYMENTS_ENABLED: "1", ...extra });

beforeEach(() => resetLimits());

const rows = (r: Array<Row>) => ({ rows: r, rowCount: r.length });

function world(reply: (sql: string, params: Array<unknown>) => Array<Row> | undefined = () => undefined) {
  const query: Query = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return rows([{ hits: 1 }]);}
    if (sql.includes("access_tokens")) {
      return rows([{
        id: USER, display_name: "이민아", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null,
        period_ends_at: null, created_at: NOW.toISOString(), token_expires_at: "2099-01-01T00:00:00Z",
        is_employer: true, company_id: COMPANY, company_role: "ADMIN",
      }]);
    }
    return rows(reply(sql, params) ?? []);
  };
  return { query };
}

test("the ledger keeps returning past Stripe payments: description, amountUsd, and receiptUrl", async () => {
  const w = world((sql) => sql.includes("FROM billing_ledger") ? [{
    id: "f1000000-0000-4000-8000-000000000001", type: "PURCHASE", amount_micro_credits: 0, balance_after: 90_000_000,
    reference_id: "in_renewal", created_at: "2026-10-01T00:00:00Z", description: "Pro 월 구독", amount_usd_cents: 10_050, receipt_url: RECEIPT,
  }] : undefined);
  const res = await handle(new Request("https://core.example/api/v1/billing/ledger", { headers: { authorization: "Bearer t" } }), envOf(), { query: w.query, now: () => NOW });
  assert.equal(res.status, 200);
  const body = await readJson<{ data: Array<Row> }>(res);
  assert.deepEqual(body.data[0], {
    id: "f1000000-0000-4000-8000-000000000001", type: "PURCHASE", amountMicroCredits: 0, balanceAfter: 90_000_000,
    referenceId: "in_renewal", createdAt: "2026-10-01T00:00:00Z", description: "Pro 월 구독", amountUsd: 100.5, receiptUrl: RECEIPT,
  });
});
