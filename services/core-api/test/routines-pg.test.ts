// Track 8-1 against a migrated Postgres (BILLING_PG_URL): constraints, the daily
// model budget, event-trigger registration and the briefing result card.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { uuid5Url } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import { runBriefings } from "../src/routes/notification-briefing.ts";
import { consumeCheckBudget } from "../src/routes/routine-turns.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const pushBot = async (userId: string): Promise<string> => {
  const id = await uuid5Url(`push:bot:${userId}`);
  await db!.pg.query(
    "INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')",
    [id, userId]);
  return id;
};

test("routine intervals, slot dedupe and event targets are enforced by the schema", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  await assert.rejects(
    db.pg.query(
      "INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes) VALUES ($1, $2, 'look_around', 60)",
      [user.id, botId]),
    /bot_routines_interval_chk/);
  const routine = await db.pg.query(
    "INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes) VALUES ($1, $2, 'look_around', 720) RETURNING id",
    [user.id, botId]);
  const routineId = String(routine.rows[0]?.id);
  await db.pg.query(
    `INSERT INTO bot_wakeups (routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for)
     VALUES ($1, $2, $3, 'routine:one', '2026-12-19T08:15', now())`,
    [routineId, user.id, botId]);
  await assert.rejects(
    db.pg.query(
      `INSERT INTO bot_wakeups (routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for)
       VALUES ($1, $2, $3, 'routine:two', '2026-12-19T08:15', now())`,
      [routineId, user.id, botId]),
    /duplicate key/);
  await assert.rejects(
    db.pg.query(
      "INSERT INTO bot_event_triggers (bot_id, service, event_type) VALUES ($1, 'SLACK', 'MESSAGE')",
      [botId]),
    /bot_event_triggers_service_chk/);
  const threadId = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)",
    [threadId, user.id, botId]);
  await db.pg.query(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status,
       conversation_id, title, options, tool_args)
     VALUES ($1, $2, 'CHECK_OFFER', $1, 'hash', 'PENDING', $3, '확인', '[]'::jsonb, '{}'::jsonb)`,
    [crypto.randomUUID(), user.id, threadId]);
});

test("only model-called checks consume the plan's daily budget", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const now = new Date();
  assert.equal(await consumeCheckBudget(db.pg.query, user.id, "FREE", now), true);
  assert.equal(await consumeCheckBudget(db.pg.query, user.id, "FREE", now), true);
  assert.equal(await consumeCheckBudget(db.pg.query, user.id, "FREE", now), false);
});

test("the event-trigger registry lists every F-10 target even with flags off", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await pushBot(user.id);
  const res = await db.call(user, "GET", "/bots/push/event-triggers", undefined, {}, {
    env: {
      GOOGLE_GMAIL_BETA_ENABLED: "false",
      GOOGLE_CALENDAR_ENABLED: "false",
      GOOGLE_DRIVE_ENABLED: "false",
      EMAIL_INBOUND_ENABLED: "false",
    },
  });
  assert.equal(res.status, 200);
  const rawTriggers = res.data.triggers;
  const triggers = (Array.isArray(rawTriggers) ? rawTriggers : []).filter(isJsonObject);
  assert.equal(triggers.length, 7);
  const services = [...new Set(triggers.map((row) => String(row.service)))];
  services.sort((a, b) => a.localeCompare(b));
  assert.deepEqual(
    services,
    ["EMAIL", "GMAIL", "GOOGLE_CALENDAR", "GOOGLE_DRIVE", "INTERNAL"]);
  assert.equal(
    triggers.filter((row) => row.service !== "INTERNAL").every((row) => row.active === false),
    true,
    "external targets stay registered but do not run while their flags are off",
  );
  const stored = await db.pg.query(
    "SELECT count(*)::int AS n FROM bot_event_triggers WHERE bot_id = (SELECT id FROM bots WHERE user_id = $1 AND kind = 'push')",
    [user.id]);
  assert.equal(stored.rows[0]?.n, 7);
});

test("the briefing writes one A2UI result card whose source_id is verified", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  const threadId = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)",
    [threadId, user.id, botId]);
  const postingId = await db.posting("Acme");
  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const day = kstNow.toISOString().slice(0, 10);
  const deadline = new Date(Date.parse(`${day}T00:00:00Z`) + 3 * 24 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
  await db.pg.query("UPDATE job_postings SET deadline = $2 WHERE id = $1", [postingId, deadline]);
  await db.pg.query("INSERT INTO bookmarks (user_id, posting_id) VALUES ($1, $2)", [user.id, postingId]);
  const now = new Date(Date.parse(`${day}T09:00:00+09:00`));
  const userRow: UserRow = {
    id: user.id, displayName: "Ada", locale: "ko", email: "", provider: "test", plan: "PRO",
    subscriptionStatus: "ACTIVE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null,
  };
  const ctx: Ctx = {
    request: new Request("https://core.example/api/v1/internal/notifications/run", { method: "POST" }),
    env: { APP_ENV: "production" },
    deps: { query: db.pg.query, fetch: async () => new Response("{}", { status: 200 }) },
    rid: "rid",
    url: new URL("https://core.example/api/v1/internal/notifications/run"),
    user: userRow,
    now,
  };
  assert.equal(await runBriefings(ctx), 1);
  assert.equal(await runBriefings(ctx), 0, "the day is claimed once");
  const events = await db.pg.query(
    "SELECT payload FROM chat_events WHERE job_id IN (SELECT id FROM ai_jobs WHERE conversation_id = $1) AND type = 'result'",
    [threadId]);
  assert.equal(events.rowCount, 1);
  const payload = events.rows[0]?.payload;
  const card = isJsonObject(payload) ? payload : {};
  const sources = (Array.isArray(card.sources) ? card.sources : []).filter(isJsonObject)
    .map((source) => ({ kind: String(source.kind), id: String(source.id) }));
  assert.deepEqual(sources, [{ kind: "posting", id: postingId }]);
  assert.equal(Array.isArray(card.bullets) ? card.bullets.length : 0, 1);
  const messages = await db.pg.query(
    "SELECT text FROM messages WHERE conversation_id = $1 AND role = 'ASSISTANT'", [threadId]);
  assert.equal(messages.rowCount, 1);
});