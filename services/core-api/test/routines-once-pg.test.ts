// Routine bookkeeping on a migrated Postgres (BILLING_PG_URL): a slot from before the routine, a run that ends
// with a card, and one item that both a check routine and an event trigger pick up in the same hour.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { uuid5Url } from "../src/http.ts";
import { runEventTriggers } from "../src/routes/event-wakeups.ts";
import { runRoutines } from "../src/routes/routine-runs.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import type { Query } from "../src/db.ts";
import type { Ctx } from "../src/types.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const TOKEN = "job-token";
const RUN = "https://core.example/api/v1/internal/notifications/run";
// The 12:15 slot of a 4-hourly check, in Korean time.
const SLOT = new Date("2031-03-04T12:15:00+09:00");

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown>) => (await db!.pg.query(text, params)).rows;

const mine = new Set<string>();

/** A Push Bot, an interview tomorrow and, unless off, a thread and a 4-hourly check routine made at `routineAt`. */
const setup = async (routineAt: Date | null, withThread = true) => {
  const user = await db!.person("PRO");
  mine.add(user.id);
  const bot = await uuid5Url(`push:bot:${user.id}`);
  mine.add(bot);
  const thread = crypto.randomUUID();
  await sql("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')", [bot, user.id]);
  if (withThread) {
    await sql("INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)", [thread, user.id, bot]);
  }
  await sql(
    "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at) VALUES (gen_random_uuid(), $1, 'INTERVIEW', 'Interview', $2, $2)",
    [user.id, new Date(SLOT.getTime() + 24 * 60 * 60 * 1000).toISOString()]);
  if (routineAt) {
    await sql(
      "INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes, created_at) VALUES ($1, $2, 'check', 240, $3)",
      [user.id, bot, routineAt.toISOString()]);
  }
  return { user, bot, thread };
};

const tick = async (now: Date): Promise<void> => {
  // The database clock decides whether a slot is late, so the tick's time stands in for it. The tick covers every
  // user, so rows of other tests that share the database are left out.
  const clocked: Query = async (text, params) => {
    if (text === "SELECT now() AS now") {return { rows: [{ now }], rowCount: 1 };}
    const found = await db!.pg.query(text, params);
    if (!/FROM (bot_(routines r|event_triggers t)\s+JOIN|bots b\s+WHERE)/.test(text)) {return found;}
    const rows = found.rows.filter((row) => mine.has(String(row.user_id ?? row.id)));
    return { rows, rowCount: rows.length };
  };
  const owner = await db!.person("PRO");
  const ctx: Ctx = {
    request: new Request(RUN, { method: "POST" }),
    env: { APP_ENV: "production", AI_ORIGIN: "https://ai.example" },
    deps: { query: clocked, transaction: db!.pg.transaction, fetch: async () => new Response("{}") },
    rid: "rid",
    url: new URL(RUN),
    user: {
      id: owner.id, displayName: "bot test", locale: "ko", email: "", provider: "test", plan: "PRO",
      subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
      accountType: "PERSONAL", companyId: null, companyRole: null,
    },
    now,
  };
  await runRoutines(ctx);
  await runEventTriggers(ctx);
};

const wakeups = async (userId: string, source = "%") => (await sql(
  "SELECT source, status, reason FROM bot_wakeups WHERE user_id = $1 AND source LIKE $2 ORDER BY source", [userId, source]))
  .map((row) => [row.source, row.status, row.reason]);

test("a slot from before the routine existed is not recorded as missed; a later one is", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const late = new Date(SLOT.getTime() + 60 * 60 * 1000);
  const made = await setup(new Date(SLOT.getTime() + 30 * 60 * 1000));
  const older = await setup(new Date(SLOT.getTime() - 24 * 60 * 60 * 1000));
  await tick(late);
  assert.deepEqual(await wakeups(made.user.id, "routine"), []);
  assert.deepEqual(await wakeups(older.user.id, "routine"), [["routine", "SKIPPED", "missed"]]);
});

test("an interview that the check routine takes up does not wake the Bot a second time", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const both = await setup(new Date(SLOT.getTime() - 24 * 60 * 60 * 1000));
  const eventOnly = await setup(null);
  await tick(SLOT);
  assert.deepEqual(await wakeups(both.user.id), [["routine", "QUEUED", null]]);
  assert.deepEqual(await wakeups(eventOnly.user.id), [["event", "QUEUED", null]]);
  await tick(new Date(SLOT.getTime() + 60 * 60 * 1000));
  assert.deepEqual(await wakeups(both.user.id, "event"), [], "nor an hour later");
});

test("a background run that ends with a card is done", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user, bot, thread } = await setup(null);
  const [job, wakeup] = [crypto.randomUUID(), crypto.randomUUID()];
  await sql(
    `INSERT INTO bot_wakeups (id, user_id, bot_id, dedupe_key, slot_key, scheduled_for, status, source, job_id)
     VALUES ($1, $2, $3, 'proposed:' || $4, 'slot', now(), 'RUNNING', 'proposed', $5)`, [wakeup, user.id, bot, wakeup, job]);
  await sql(
    `INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, created_at, updated_at)
     VALUES ($1, 'chat', 'q:chat', $2, 'DONE', 3, $3::jsonb, $4, now(), now())`,
    [job, user.id, JSON.stringify({ origin: "routine", wakeupId: wakeup }), thread]);
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ userId: user.id, conversationId: thread, jobId: job, outcome: "waiting" }),
  }), { APP_ENV: "production", INTERNAL_JOB_TOKEN: TOKEN }, { query: db.pg.query, transaction: db.pg.transaction, now: () => new Date(), fetch: async () => new Response("{}") });
  assert.equal(res.status, 201);
  assert.deepEqual(await wakeups(user.id), [["proposed", "DONE", null]]);
});

const threads = async (userId: string) => (await sql("SELECT id FROM conversations WHERE user_id = $1", [userId])).length;

const makeCheck = async (made: Awaited<ReturnType<typeof setup>>) => {
  const res = await db!.call(made.user, "POST", `/bots/${made.bot}/routines`, { kind: "check", intervalMinutes: 240 });
  assert.equal(res.status, 201);
};

test("a check made before the first message runs", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const made = await setup(null, false);
  await makeCheck(made);
  await tick(SLOT);
  const rows = await sql("SELECT status, reason, job_id IS NOT NULL AS has_job FROM bot_wakeups WHERE user_id = $1", [made.user.id]);
  assert.deepEqual(rows, [{ status: "QUEUED", reason: null, has_job: true }]);
  assert.equal(await threads(made.user.id), 1);
});

test("a check made after the first message keeps the one chat", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const made = await setup(null);
  await makeCheck(made);
  assert.equal(await threads(made.user.id), 1);
});
