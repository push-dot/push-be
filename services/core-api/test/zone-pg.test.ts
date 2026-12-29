// Briefings, deadline pushes and the agenda day follow time_zone_of (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { uuid5Url } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import { dispatchNotificationJobs } from "../src/routes/notification-jobs.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg, Person } from "../test-support/bots-pg.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const TOKEN = "job-token";
const KST_MORNING = new Date("2099-06-14T23:20:00.000Z");
const NY_BEFORE = new Date("2099-06-15T11:20:00.000Z");
const NY_MORNING = new Date("2099-06-15T12:20:00.000Z");
const INTERVIEW_AT = "2099-06-16T05:00:00.000Z";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const owner = (id: string): UserRow => ({
  id, displayName: "Ada", locale: "ko", email: "", provider: "test", plan: "PRO",
  subscriptionStatus: "ACTIVE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
  accountType: "PERSONAL", companyId: null, companyRole: null,
});

const runAt = async (now: Date): Promise<void> => {
  const ctx: Ctx = {
    request: new Request("https://core.example/api/v1/internal/notifications/run", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
    env: { APP_ENV: "production", INTERNAL_JOB_TOKEN: TOKEN },
    deps: { query: db!.pg.query, fetch: async () => new Response("{}") },
    rid: "rid",
    url: new URL("https://core.example/api/v1/internal/notifications/run"),
    user: owner("00000000-0000-4000-8000-000000000001"),
    now,
  };
  const res = await dispatchNotificationJobs(ctx, "/api/v1/internal/notifications/run");
  assert.equal(res?.status, 200);
};

const countOf = async (userId: string, type: string): Promise<number> => {
  const rows = await db!.pg.query(
    "SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = $2", [userId, type]);
  return Number(rows.rows[0]?.n ?? 0);
};

const messageOf = async (userId: string): Promise<string> => {
  const rows = await db!.pg.query("SELECT text FROM messages WHERE user_id = $1 AND role = 'ASSISTANT'", [userId]);
  return rows.rows.map((row) => String(row.text ?? "")).join("\n");
};

const prepare = async (version: string): Promise<Person> => {
  const person = await db!.person("PRO");
  await db!.pg.query("UPDATE users SET time_zone = 'America/New_York' WHERE id = $1", [person.id]);
  await db!.pg.query("UPDATE user_consents SET ai_transfer_version = $2 WHERE user_id = $1", [person.id, version]);
  const bot = await uuid5Url(`push:bot:${person.id}`);
  await db!.pg.query("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')", [bot, person.id]);
  await db!.pg.query(
    "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)",
    [crypto.randomUUID(), person.id, bot]);
  return person;
};

test("08:20 Korean time briefs only the account still on Korean time; 08:20 New York briefs the other once", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const pg = db.pg;
  const consented = await prepare("2.1");
  const older = await prepare("2.0");
  const zones = await pg.query("SELECT time_zone_of($1::uuid) AS consented, time_zone_of($2::uuid) AS older", [consented.id, older.id]);
  assert.equal(zones.rows[0]?.consented, "America/New_York");
  assert.equal(zones.rows[0]?.older, "Asia/Seoul");
  const posting = await db.posting("Acme");
  await pg.query("UPDATE job_postings SET deadline = '2099-06-18' WHERE id = $1", [posting]);
  await pg.query("INSERT INTO bookmarks (user_id, posting_id) VALUES ($1, $3), ($2, $3)", [consented.id, older.id, posting]);
  for (const person of [consented, older]) {
    await pg.query(
      "INSERT INTO calendar_events (id, user_id, type, title, starts_at, ends_at) VALUES ($1, $2, 'INTERVIEW', 'onsite', $3, $3)",
      [crypto.randomUUID(), person.id, INTERVIEW_AT]);
  }

  await runAt(KST_MORNING);
  assert.equal(await countOf(older.id, "AI_DONE"), 1);
  assert.equal(await countOf(consented.id, "AI_DONE"), 0);
  assert.match(await messageOf(older.id), /14:00/);
  assert.equal(await countOf(consented.id, "DEADLINE"), 0);

  await runAt(NY_BEFORE);
  assert.equal(await countOf(consented.id, "AI_DONE"), 0);
  assert.equal(await countOf(consented.id, "DEADLINE"), 0);

  await runAt(NY_MORNING);
  assert.equal(await countOf(consented.id, "AI_DONE"), 1);
  assert.match(await messageOf(consented.id), /01:00/);
  assert.equal(await countOf(consented.id, "DEADLINE"), 0);

  await runAt(NY_MORNING);
  assert.equal(await countOf(consented.id, "AI_DONE"), 1);
  assert.equal(await countOf(older.id, "AI_DONE"), 1);
  assert.equal(await countOf(consented.id, "DEADLINE"), 0);
});

test("a task finished at 22:00 New York time yesterday is not done today at 09:00 there", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const person = await prepare("2.1");
  const late = crypto.randomUUID();
  const nine = new Date("2027-01-12T14:00:00.000Z");
  await db.pg.query(
    "INSERT INTO bot_tasks (id, user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'late yesterday', 'done', $3, $3)",
    [late, person.id, "2027-01-12T03:00:00.000Z"]);
  await db.pg.query(
    "INSERT INTO bot_tasks (id, user_id, title, status, created_at, updated_at) VALUES ($1, $2, 'this morning', 'done', $3, $3)",
    [crypto.randomUUID(), person.id, "2027-01-12T13:20:00.000Z"]);
  const res = await db.call(person, "GET", "/me/agenda", undefined, { now: () => nine });
  assert.equal(res.status, 200);
  const payload = res.body.data;
  assert.ok(isJsonObject(payload));
  const counts = payload.counts;
  assert.ok(isJsonObject(counts));
  assert.equal(counts.doneToday, 1);
  const sections = payload.sections;
  assert.ok(Array.isArray(sections));
  const done = sections.find((entry) => isJsonObject(entry) && entry.section === "done_today");
  assert.ok(isJsonObject(done));
  const items = done.items;
  assert.ok(Array.isArray(items));
  const ids = items.filter(isJsonObject).map((item) => String(item.id));
  assert.equal(ids.includes(late), false);
});
