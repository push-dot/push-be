// A booked follow-up: the dispatcher hears its id and time, and core's route starts what is due, once (BILLING_PG_URL).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { uuid5Url } from "../src/http.ts";
import { cancelFollowup, proposeFollowup } from "../src/routes/followups.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { ctxFor, parseJson } from "../test-support/recorder.ts";
import type { Ctx } from "../src/types.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = { skip: URL_ ? false : "set BILLING_PG_URL to a migrated Postgres" };
const ENV = { APP_ENV: "production", INTERNAL_JOB_TOKEN: "job-token", AI_ORIGIN: "https://ai.example", BOT_CHECKS_ENABLED: "true", DISPATCH_ORIGIN: "https://dispatch.test", DISPATCH_SECRET: "d" };

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const sql = async (text: string, params: Array<unknown>) => (await db!.pg.query(text, params)).rows;

const setup = async () => {
  const user = await db!.person("PRO");
  const bot = await uuid5Url(`push:bot:${user.id}`);
  await sql("INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')", [bot, user.id]);
  await sql("INSERT INTO conversations (id, user_id, title, bot_id) VALUES (gen_random_uuid(), $1, 'Push Bot', $2)", [user.id, bot]);
  return { user, bot };
};

const ctxOf = (userId: string, fetchImpl: typeof fetch, body: unknown): Ctx => {
  const ctx = ctxFor({ query: db!.pg.query, transaction: db!.pg.transaction, fetch: fetchImpl }, ENV, new Date());
  ctx.user.id = userId;
  ctx.request = new Request("https://core.example", { method: "POST", body: JSON.stringify(body) });
  return ctx;
};

const bookIn = async (who: { user: { id: string }; bot: string }, minutes: number, answer = 200) => {
  const told: Array<{ url: string; body: unknown }> = [];
  const res = await proposeFollowup(ctxOf(who.user.id, async (url, init) => {
    told.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}", { status: answer });
  }, { at: new Date(Date.now() + minutes * 60_000).toISOString(), note: "check" }), who.bot);
  assert.equal(res.status, 201);
  return { ...parseJson<{ data: { id: string; scheduledFor: string } }>(await res.text()).data, told };
};

// The time passing, for one row.
const comeDue = (id: string) => sql("UPDATE bot_wakeups SET scheduled_for = now() - interval '1 second' WHERE id = $1", [id]);
const statusOf = async (id: string) => (await sql("SELECT status FROM bot_wakeups WHERE id = $1", [id]))[0]?.status;
const jobsOf = async (userId: string) => (await sql("SELECT id FROM ai_jobs WHERE user_id = $1", [userId])).length;

const run = () => handle(
  new Request("https://core.example/api/v1/internal/notifications/followups-due", { method: "POST", headers: { authorization: "Bearer job-token" } }),
  ENV, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date(), fetch: async () => new Response("{}") });

void test("the dispatcher hears the id and time; the run starts it when due and not before, and only once", SKIP, async () => {
  const who = await setup();
  const booked = await bookIn(who, 6);
  assert.deepEqual(booked.told, [{ url: "https://dispatch.test/internal/followup", body: { id: booked.id, at: booked.scheduledFor } }]);
  assert.equal((await run()).status, 200);
  assert.equal(await statusOf(booked.id), "QUEUED");
  await comeDue(booked.id);
  await Promise.all([run(), run(), run()]);
  assert.equal(await statusOf(booked.id), "RUNNING");
  assert.equal(await jobsOf(who.user.id), 1);
});

void test("two due at once both start, and a canceled one does not", SKIP, async () => {
  const who = await setup();
  // A dispatcher that does not know the route (an older release) is no error for the booking.
  const [one, two, gone] = [await bookIn(who, 6), await bookIn(who, 6, 404), await bookIn(who, 6)];
  await cancelFollowup(ctxOf(who.user.id, async () => new Response("{}"), {}), gone.id);
  for (const booked of [one, two, gone]) {await comeDue(booked.id);}
  await run();
  assert.deepEqual([await statusOf(one.id), await statusOf(two.id), await statusOf(gone.id)], ["RUNNING", "RUNNING", "CANCELED"]);
});

void test("the route takes the job token only", SKIP, async () => {
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/followups-due", { method: "POST" }),
    ENV, { query: db!.pg.query, now: () => new Date() });
  assert.equal(res.status, 401);
});
