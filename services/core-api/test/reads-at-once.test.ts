import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = new Date("2026-10-21T00:00:00.000Z");

type Row = Awaited<ReturnType<Query>>["rows"][number];

const done = (found: Array<Row>) => ({ rows: found, rowCount: found.length });

/** A query joins the round that is open. A round ends for all its queries at once, so the rounds are the depth of the chain. */
function world(reply: (sql: string, params: Array<unknown>) => Array<Row> | undefined = () => undefined) {
  let open: Promise<void> | null = null;
  const seen = { rounds: 0 };
  const query: Query = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return done([{ hits: 1 }]);}
    if (sql.includes("access_tokens")) {
      return done([{ id: USER, display_name: "Ada", locale: "ko", plan: "PRO", subscription_status: "ACTIVE", stripe_customer_id: null,
        period_ends_at: null, created_at: NOW.toISOString(), token_expires_at: "2099-01-01T00:00:00Z", is_employer: false, company_id: null, company_role: null }]);
    }
    open ??= sleep(5).then(() => { open = null; seen.rounds += 1; });
    await open;
    return done(reply(sql, params) ?? []);
  };
  return { seen, query };
}

const get = async (path: string, query: Query) => {
  const res = await handle(new Request(`https://core.example/api/v1${path}`, { headers: { authorization: "Bearer t" } }),
    { APP_ENV: "production" }, { query, now: () => NOW });
  const body: { data: Row } = await res.json();
  return { status: res.status, data: body.data };
};

beforeEach(() => resetLimits());

const rowsFor = (sql: string): Array<Row> | undefined => {
  if (sql.startsWith("SELECT 1 FROM billing_ledger")) {return [{}];}
  if (sql.includes("bot_state_v") || sql.includes("FROM bots b WHERE")) {return [{ bot_id: "b0000000-0000-4000-8000-000000000001", user_id: USER, kind: "push", display_name: "Push" }];}
  if (sql.includes("FROM profiles p")) {return [{ user_id: USER, display_name: "Ada" }];}
  return undefined;
};

// The rounds after the sign-in and the limit.
for (const [path, most] of [["/billing", 2], ["/me/code-limits", 2], ["/me/profile", 1], ["/bots/push", 2], ["/integrations/google", 1]] as const) {
  test(`GET ${path} asks the database in at most ${most} rounds`, async () => {
    const w = world(rowsFor);
    assert.equal((await get(path, w.query)).status, 200);
    assert.ok(w.seen.rounds <= most, `${w.seen.rounds} rounds`);
  });
}

// A lapsed Google Play row still asking the store is covered by iap-replacement-pg.test.ts ("a read after a lost Play renewal notice").
test("a month not yet granted shows the new grant in the same billing answer", async () => {
  let granted = 0;
  const w = world((sql, params) => {
    if (sql.startsWith("INSERT INTO billing_ledger")) {granted = Number(params.find((value) => typeof value === "number" && value > 0));}
    if (sql.includes("SELECT balance_after FROM billing_ledger WHERE user_id = $1 ORDER BY seq")) {return [{ balance_after: granted }];}
    return undefined;
  });
  const res = await get("/billing", w.query);
  assert.equal(res.status, 200);
  assert.ok(granted > 0);
  assert.equal(res.data.balanceMicroCredits, granted);
});
