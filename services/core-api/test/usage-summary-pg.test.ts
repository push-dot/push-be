// GET /ai/usage/summary on a migrated Postgres (BILLING_PG_URL): bucket boundaries, the
// billing write-off subtraction and the CSV row cap are rules of the SQL, so the real schema shows them.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Query } from "../src/db.ts";
import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const AUTH_NOW = "2026-11-12T00:00:00.000Z";
const FROM = "2026-12-20T00:00:00Z";
const TO = "2026-12-22T00:00:00Z";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type ModelUsage = { model: string; inputTokens: number; outputTokens: number; settledMicroCredits: number; managed: boolean };
type BucketUsage = {
  start: string;
  models: Array<ModelUsage>;
  settledMicroCredits: number;
  writeOffMicroCredits: number;
  totalMicroCredits: number;
};

const run = (sql: string, params: Array<unknown> = []) => db!.pg.query(sql, params);

const usage = async (
  user: Person,
  more: { model?: string; micro?: number; input?: number; output?: number; status?: string; at?: string; provider?: string; source?: string } = {},
) => {
  await run(
    `INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source)
     VALUES ($1::uuid, $2::uuid, $9, $3, true, $4, $5, $6, $7, COALESCE($8::timestamptz, now()), $10)`,
    [
      crypto.randomUUID(), user.id, more.model ?? "m", more.input ?? 1, more.output ?? 1,
      more.micro ?? 100, more.status ?? "SETTLED", more.at ?? null, more.provider ?? "OPENROUTER", more.source ?? "chat",
    ]);
};

const writeOff = async (user: Person, micro: number, at: string) => {
  await run(
    `INSERT INTO billing_ledger (id, user_id, type, amount_micro_credits, balance_after, reference_id, created_at)
     VALUES ($1::uuid, $2::uuid, 'WRITE_OFF', $3, 0, $4, $5::timestamptz)`,
    [crypto.randomUUID(), user.id, micro, crypto.randomUUID(), at]);
};

const range = (from: string, to: string, extra = "") =>
  `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${extra}`;

const isBucket = (value: unknown): value is BucketUsage =>
  typeof value === "object" && value !== null && "start" in value && "models" in value;

const summary = async (user: Person, query: string): Promise<Array<BucketUsage>> => {
  const res = await db!.call(user, "GET", "/ai/usage/summary?" + query);
  assert.equal(res.status, 200, JSON.stringify(res.error));
  const buckets = res.data.buckets;
  assert.ok(Array.isArray(buckets));
  const list = buckets.filter(isBucket);
  assert.equal(list.length, buckets.length);
  return list;
};

const isItem = (value: unknown): value is { provider: string; model: string; managed: boolean } =>
  typeof value === "object" && value !== null && "provider" in value && "model" in value && "managed" in value;

// bots-pg's call parses JSON; CSV needs the raw Response.
const rawGet = async (user: Person, path: string): Promise<Response> => {
  resetLimits();
  const query: Query = async (sql, params = []) => {
    if (sql.includes("rate_limits")) {return { rows: [{ hits: 1 }], rowCount: 1 };}
    if (sql.includes("access_tokens")) {
      return {
        rows: [{
          id: user.id, display_name: "bot test", locale: "ko", plan: user.plan, subscription_status: "NONE",
          stripe_customer_id: null, period_ends_at: null, created_at: AUTH_NOW, token_expires_at: "2099-01-01T00:00:00Z",
          is_employer: false, company_id: null, company_role: null,
        }],
        rowCount: 1,
      };
    }
    if (sql.includes("idempotency_keys") && sql.includes("INSERT")) {return { rows: [{ id: crypto.randomUUID() }], rowCount: 1 };}
    if (sql.includes("idempotency_keys")) {return { rows: [], rowCount: 0 };}
    return db!.pg.query(sql, params);
  };
  const env: CoreEnv = { APP_ENV: "production" };
  const deps: Deps = { query, transaction: db!.pg.transaction, now: () => new Date() };
  return handle(new Request("https://core.example/api/v1" + path, {
    method: "GET",
    headers: new Headers({ authorization: "Bearer bots-pg" }),
  }), env, deps);
};

test("a month's total subtracts write-offs and equals billing spentMicroCredits", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const now = new Date();
  const at = now.toISOString();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
  await usage(user, { micro: 1_000_000, at });
  await usage(user, { micro: 500_000, at, model: "other" });
  await writeOff(user, 400_000, at);

  // Same instant as the seeded rows, so a month boundary between the calls cannot split them.
  const billing = await db.call(user, "GET", "/billing", undefined, { now: () => now });
  assert.equal(billing.status, 200);
  const spent = Number(billing.data.spentMicroCredits);

  const buckets = await summary(user, range(monthStart, monthEnd, "&bucket=month"));
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].settledMicroCredits, 1_500_000);
  assert.equal(buckets[0].writeOffMicroCredits, 400_000);
  assert.equal(buckets[0].totalMicroCredits, 1_100_000);
  assert.equal(buckets[0].totalMicroCredits, spent);
  assert.deepEqual(buckets[0].models.map((row) => [row.model, row.settledMicroCredits]), [
    ["Push", 1_500_000],
  ]);
});

test("day buckets start in tz: 2026-12-20T16:00Z is 2026-12-21 in Asia/Seoul and 2026-12-20 in UTC", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await usage(user, { at: "2026-12-20T16:00:00Z" });

  const seoul = await summary(user, range(FROM, TO, "&bucket=day&tz=Asia/Seoul"));
  assert.deepEqual(seoul.map((row) => row.start), ["2026-12-21T00:00:00Z"]);

  const utc = await summary(user, range(FROM, TO, "&bucket=day&tz=UTC"));
  assert.deepEqual(utc.map((row) => row.start), ["2026-12-20T00:00:00Z"]);
});

test("bad bucket, tz or a range over 366 days is a 400 VALIDATION_ERROR", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const cases = [
    { query: range(FROM, TO, "&bucket=year"), field: "bucket" },
    { query: range(FROM, TO, "&bucket=day&tz=Mars/Olympus"), field: "tz" },
    { query: range("2020-01-01T00:00:00Z", "2021-01-03T00:00:00Z", "&bucket=day"), field: "to" },
  ];
  for (const item of cases) {
    const res = await db.call(user, "GET", "/ai/usage/summary?" + item.query);
    assert.equal(res.status, 400, item.query);
    assert.equal(res.error?.code, "VALIDATION_ERROR", item.query);
    assert.equal(res.error?.details.field, item.field, item.query);
  }
});

test("CSV escapes a formula model and sets the attachment headers", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await usage(user, { model: "=SUM(A1)", micro: 123, at: "2026-12-20T16:00:00Z", provider: "ANTHROPIC", source: "code_run" });

  const res = await rawGet(user, "/ai/usage/summary?" + range(FROM, TO, "&bucket=day&tz=UTC&format=csv"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(res.headers.get("content-disposition"), 'attachment; filename="usage.csv"');
  assert.equal(res.headers.get("x-truncated"), null);
  const text = await res.text();
  assert.equal(text.split("\n")[0], "bucket,model,input_tokens,output_tokens,settled_micro_credits,managed");
  assert.ok(text.includes(",'=SUM(A1),"), text);
});

test("CSV reads 50001 rows, writes 50000 and marks the truncation", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await run(
    `INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, source)
     SELECT md5($1::uuid::text || ':' || g)::uuid, $1::uuid, 'ANTHROPIC', 'm' || g, true, 1, 1, 1, 'SETTLED', $2::timestamptz, 'code_run'
     FROM generate_series(1, 50001) AS g`,
    [user.id, "2026-12-20T16:00:00Z"]);

  const res = await rawGet(user, "/ai/usage/summary?" + range(FROM, TO, "&bucket=day&tz=UTC&format=csv"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-truncated"), "true");
  const lines = (await res.text()).trimEnd().split("\n");
  assert.equal(lines.length, 50_002);
  assert.equal(lines[0], "bucket,model,input_tokens,output_tokens,settled_micro_credits,managed");
  assert.equal(lines.at(-1), "# truncated at 50000 rows");
  assert.equal(lines.length - 2, 50_000);
});

test("another user's usage never appears", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const [mine, theirs] = [await db.person("PRO"), await db.person("PRO")];
  await usage(mine, { micro: 1_000_000, at: "2026-12-20T16:00:00Z" });
  await usage(theirs, { micro: 9_000_000, at: "2026-12-20T16:00:00Z" });

  const buckets = await summary(mine, range(FROM, TO, "&bucket=day&tz=UTC"));
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].settledMicroCredits, 1_000_000);
  assert.deepEqual(buckets[0].models.map((row) => row.model), ["Push"]);
});

test("own-key runs keep their model, everything else is one Push entry", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const at = "2026-12-20T16:00:00Z";
  const own = { at, source: "code_run" };
  await usage(user, { ...own, provider: "ANTHROPIC", model: "anthropic/claude-sonnet-5-5", input: 1000, output: 100, micro: 12_336 });
  await usage(user, { ...own, provider: "OPENAI", model: "openai/gpt-6-luna", input: 10, output: 5, micro: 0 });
  await usage(user, { at, provider: "OPENAI", source: "chat", model: "secret-chat-model", input: 7, output: 3, micro: 500 });
  await usage(user, { ...own, provider: "OPENROUTER", model: "anthropic/claude-sonnet-5-5", input: 20, output: 2, micro: 600 });
  await usage(user, { at, provider: "CLOUDFLARE", source: "browser", model: "browser", input: 0, output: 0, micro: 40 });

  for (const bucket of ["day&tz=UTC", "week&tz=UTC", "month"]) {
    const buckets = await summary(user, range(FROM, TO, "&bucket=" + bucket));
    assert.equal(buckets.length, 1, bucket);
    assert.deepEqual(buckets[0].models, [
      { model: "anthropic/claude-sonnet-5-5", inputTokens: 1000, outputTokens: 100, settledMicroCredits: 12_336, managed: false },
      { model: "openai/gpt-6-luna", inputTokens: 10, outputTokens: 5, settledMicroCredits: 0, managed: false },
      { model: "Push", inputTokens: 27, outputTokens: 5, settledMicroCredits: 1140, managed: true },
    ], bucket);
    assert.equal(buckets[0].settledMicroCredits, 13_476, bucket);
  }

  const csv = await (await rawGet(user, "/ai/usage/summary?" + range(FROM, TO, "&bucket=day&tz=UTC&format=csv"))).text();
  const lines = csv.trimEnd().split("\n");
  assert.equal(lines[0], "bucket,model,input_tokens,output_tokens,settled_micro_credits,managed");
  assert.equal(lines.length, 4, csv);
  assert.ok(lines[1].endsWith(",1000,100,12336,false"), csv);
  assert.ok(lines[2].endsWith(",10,5,0,false"), csv);
  assert.ok(lines[3].endsWith(",Push,27,5,1140,true"), csv);
  assert.equal(/secret-chat-model|browser/.test(csv), false, csv);

  const res = await db.call(user, "GET", "/ai/usage?limit=50");
  assert.equal(res.status, 200);
  const data: unknown = res.body.data;
  assert.ok(Array.isArray(data));
  const items = data.filter(isItem);
  assert.equal(items.length, 5);
  assert.deepEqual(items.filter((item) => item.managed === false).map((item) => [item.provider, item.model]).sort((a, b) => a[0].localeCompare(b[0])), [
    ["ANTHROPIC", "anthropic/claude-sonnet-5-5"],
    ["OPENAI", "openai/gpt-6-luna"],
  ]);
  assert.deepEqual(items.filter((item) => item.managed === true).map((item) => [item.provider, item.model]), [
    ["Push", "Push"], ["Push", "Push"], ["Push", "Push"],
  ]);
  assert.equal(/secret-chat-model|browser|OPENROUTER|CLOUDFLARE/.test(JSON.stringify(res.body)), false);
  assert.equal(items.some((item) => "source" in item), false);
});
