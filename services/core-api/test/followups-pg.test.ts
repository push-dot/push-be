// 4-6a against a migrated Postgres (BILLING_PG_URL): proposed follow-up limits, cancel and the cron claim.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { uuid5Url } from "../src/http.ts";
import { isJsonObject } from "../src/json.ts";
import { runProposedFollowups } from "../src/routes/routine-runs.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";
const SECRET = "followups-internal-secret";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Person = { id: string; plan: string };

const pushBot = async (userId: string): Promise<string> => {
  const id = await uuid5Url(`push:bot:${userId}`);
  await db!.pg.query(
    "INSERT INTO bots (id, user_id, kind, display_name) VALUES ($1, $2, 'push', 'Push Bot')",
    [id, userId]);
  return id;
};

// propose_followup is an always-ask tool, so each call carries an approved card for exactly these arguments.
const propose = async (user: Person, botId: string, at: Date, note: string, now = new Date()) => {
  const approval = crypto.randomUUID();
  await db!.pg.query(
    "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, option_id, tool_name, tool_args) "
    + "VALUES ($1::uuid, $2::uuid, 'TOOL_ACTION', gen_random_uuid(), 'h', 'APPROVED', 'approve', 'propose_followup', $3::jsonb)",
    [approval, user.id, JSON.stringify({ at: at.toISOString(), note })]);
  return db!.call(
    user, "POST", `/internal/bots/${botId}/followups`, { at: at.toISOString(), note }, { now: () => now },
    {
      env: { INTERNAL_API_SECRET: SECRET },
      headers: { "x-push-internal-secret": SECRET, "x-push-act-as": user.id, "x-push-approval": approval },
    });
};

const cancel = async (user: Person, id: string) =>
  db!.call(user, "POST", `/me/followups/${id}/cancel`);

const insertProposed = async (
  userId: string,
  botId: string,
  input: { at: Date; status?: string; note?: string },
): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    `INSERT INTO bot_wakeups (id, routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for,
       status, model_called, source, payload)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, false, 'proposed', $8::jsonb)`,
    [id, userId, botId, `proposed:${crypto.randomUUID()}`, input.at.toISOString(),
      input.at.toISOString(), input.status ?? "QUEUED", JSON.stringify({ note: input.note ?? "확인" })]);
  return id;
};

// The cron goes over every user of the shared database. It is handed this person's rows only, at a database time
// in 2100, so that no run of another test file takes them: nothing there is due before real time.
const CRON_TIME = Date.parse("2100-01-02T00:00:00Z");
const ownQuery = (userId: string): BotsPg["pg"]["query"] => async (sql, params = []) => {
  if (/^\s*SELECT (now|clock_timestamp)\(\)/i.test(sql)) {return { rows: [{ now: new Date(CRON_TIME).toISOString() }], rowCount: 1 };}
  if (!sql.includes("FOR UPDATE SKIP LOCKED")) {return db!.pg.query(sql, params);}
  const scoped = sql.replace("source = 'proposed'", `source = 'proposed' AND user_id = $${params.length + 1}`);
  return db!.pg.query(scoped, [...params, userId]);
};

const ctxFor = (user: Person): Ctx => {
  const userRow: UserRow = {
    id: user.id, displayName: "bot test", locale: "ko", email: "", provider: "test", plan: user.plan,
    subscriptionStatus: "NONE", stripeCustomerId: null, periodEndsAt: null, createdAt: "",
    accountType: "PERSONAL", companyId: null, companyRole: null,
  };
  return {
    request: new Request("https://core.example/api/v1/internal/notifications/run", { method: "POST" }),
    env: { APP_ENV: "production", AI_ORIGIN: "https://ai.example" },
    deps: {
      query: ownQuery(user.id),
      transaction: db!.pg.transaction,
      fetch: async () => new Response("{}", { status: 200 }),
    },
    rid: "rid",
    url: new URL("https://core.example/api/v1/internal/notifications/run"),
    user: userRow,
    now: new Date(),
  };
};

test("five pending proposals are the limit", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  for (let i = 0; i < 5; i += 1) {
    const res = await propose(user, botId, new Date(Date.now() + (i + 1) * 60 * 60 * 1000), `확인 ${i}`);
    assert.equal(res.status, 201);
    assert.equal(res.data.status, "QUEUED");
    assert.equal(res.data.note, `확인 ${i}`);
    assert.equal(typeof res.data.id, "string");
    assert.equal(typeof res.data.scheduledFor, "string");
  }
  const sixth = await propose(user, botId, new Date(Date.now() + 6 * 60 * 60 * 1000), "여섯 번째");
  assert.equal(sixth.status, 409);
  assert.equal(sixth.error?.code, "FOLLOWUP_LIMIT");
  assert.deepEqual(sixth.error?.details, { reason: "PENDING", limit: 5 });
});

test("ten proposals per KST day are the limit even after cancels", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  const made: Array<string> = [];
  // One instant for every request, so a KST midnight during the test does not restart the day's count.
  const now = new Date();
  const make = async (i: number): Promise<void> => {
    const res = await propose(user, botId, new Date(now.getTime() + (i + 1) * 60 * 60 * 1000), `확인 ${i}`, now);
    assert.equal(res.status, 201);
    made.push(String(res.data.id));
  };
  const cancelAll = async (ids: Array<string>): Promise<void> => {
    for (const id of ids) {
      const res = await cancel(user, id);
      assert.equal(res.status, 200);
    }
  };
  await make(0);
  await make(1);
  await make(2);
  await make(3);
  await cancelAll(made.splice(0));
  await make(4);
  await make(5);
  await make(6);
  await make(7);
  await cancelAll(made.splice(0));
  await make(8);
  await make(9);
  const eleventh = await propose(user, botId, new Date(now.getTime() + 11 * 60 * 60 * 1000), "열한 번째", now);
  assert.equal(eleventh.status, 409);
  assert.equal(eleventh.error?.code, "FOLLOWUP_LIMIT");
  assert.deepEqual(eleventh.error?.details, { reason: "DAILY", limit: 10 });
});

test("at must be 5 minutes to 30 days out and the bot must be the caller's", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const other = await db.person("PRO");
  const botId = await pushBot(user.id);
  const otherBot = await pushBot(other.id);
  const soon = await propose(user, botId, new Date(Date.now() + 60 * 1000), "너무 이름");
  assert.equal(soon.status, 400);
  assert.equal(soon.error?.code, "VALIDATION_ERROR");
  assert.equal(soon.error?.details.field, "at");
  const far = await propose(user, botId, new Date(Date.now() + 31 * 24 * 60 * 60 * 1000), "너무 멂");
  assert.equal(far.status, 400);
  assert.equal(far.error?.details.field, "at");
  const wrongBot = await propose(user, otherBot, new Date(Date.now() + 60 * 60 * 1000), "남의 봇");
  assert.equal(wrongBot.status, 404);
  assert.equal(wrongBot.error?.code, "NOT_FOUND");
});

test("cancel is idempotent for a queued proposal and refuses the rest", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const other = await db.person("PRO");
  const botId = await pushBot(user.id);
  const made = await propose(user, botId, new Date(Date.now() + 60 * 60 * 1000), "취소할 확인");
  const id = String(made.data.id);
  const first = await cancel(user, id);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { id, status: "CANCELED" });
  const again = await cancel(user, id);
  assert.equal(again.status, 200);
  assert.deepEqual(again.data, { id, status: "CANCELED" });

  const running = await propose(user, botId, new Date(Date.now() + 2 * 60 * 60 * 1000), "실행 중");
  const runningId = String(running.data.id);
  await db.pg.query("UPDATE bot_wakeups SET status = 'RUNNING' WHERE id = $1", [runningId]);
  const refused = await cancel(user, runningId);
  assert.equal(refused.status, 409);
  assert.equal(refused.error?.code, "INVALID_TRANSITION");

  const routine = await db.pg.query(
    `INSERT INTO bot_routines (user_id, bot_id, kind, interval_minutes)
     VALUES ($1, $2, 'look_around', 720) RETURNING id`, [user.id, botId]);
  const routineWakeup = crypto.randomUUID();
  await db.pg.query(
    `INSERT INTO bot_wakeups (id, routine_id, user_id, bot_id, dedupe_key, slot_key, scheduled_for, source)
     VALUES ($1, $2, $3, $4, $5, 'slot', now(), 'routine')`,
    [routineWakeup, String(routine.rows[0]?.id), user.id, botId, `routine:${crypto.randomUUID()}`]);
  const notProposed = await cancel(user, routineWakeup);
  assert.equal(notProposed.status, 404);
  assert.equal(notProposed.error?.code, "NOT_FOUND");

  const otherMade = await propose(user, botId, new Date(Date.now() + 3 * 60 * 60 * 1000), "남의 것");
  const otherUser = await cancel(other, String(otherMade.data.id));
  assert.equal(otherUser.status, 404);
  assert.equal(otherUser.error?.code, "NOT_FOUND");
});

test("the cron claims a due proposal once, skips a canceled one and leaves a future one", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  const threadId = crypto.randomUUID();
  await db.pg.query(
    "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1, $2, 'Push Bot', $3)",
    [threadId, user.id, botId]);
  const due = await insertProposed(user.id, botId, {
    at: new Date(CRON_TIME - 60 * 1000), note: "마감 확인",
  });
  await insertProposed(user.id, botId, {
    at: new Date(CRON_TIME - 60 * 1000), status: "CANCELED", note: "취소됨",
  });
  const future = await insertProposed(user.id, botId, {
    at: new Date(CRON_TIME + 60 * 60 * 1000), note: "나중",
  });

  const ctx = ctxFor(user);
  assert.equal(await runProposedFollowups(ctx), 1);
  const rows = await db.pg.query(
    "SELECT id, status, job_id, model_called, payload FROM bot_wakeups WHERE id = ANY($1::uuid[])",
    [[due, future]]);
  const dueRow = rows.rows.find((row) => String(row.id) === due);
  const futureRow = rows.rows.find((row) => String(row.id) === future);
  assert.equal(dueRow?.status, "RUNNING");
  assert.equal(typeof dueRow?.job_id, "string");
  assert.equal(dueRow?.model_called, true);
  assert.equal(futureRow?.status, "QUEUED");
  const jobs = await db.pg.query(
    "SELECT payload FROM chat_jobs WHERE conversation_id = $1", [threadId]);
  assert.equal(jobs.rowCount, 1);
  const jobPayload = jobs.rows[0]?.payload;
  const payload = typeof jobPayload === "string" ? JSON.parse(jobPayload) : jobPayload;
  assert.equal(payload.wakeupId, due);
  assert.equal(payload.origin, "routine");
  assert.equal(typeof payload.text, "string");
  assert.match(String(payload.text), /사용자가 승인한 예약 확인 시간이에요\. 확인할 것: 마감 확인/);
  assert.equal(await runProposedFollowups(ctx), 0);
});

test("the wakeup list shows a proposed note and its canceled status", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  const made = await propose(user, botId, new Date(Date.now() + 60 * 60 * 1000), "서류 마감 확인");
  const id = String(made.data.id);
  assert.equal((await cancel(user, id)).status, 200);
  const res = await db.call(user, "GET", `/bots/${botId}/wakeups`);
  assert.equal(res.status, 200);
  const wakeups = (Array.isArray(res.data.wakeups) ? res.data.wakeups : []).filter(isJsonObject);
  const item = wakeups.find((row) => row.id === id);
  assert.equal(item?.source, "proposed");
  assert.equal(item?.note, "서류 마감 확인");
  assert.equal(item?.status, "CANCELED");
});
test("a follow-up that was claimed and never got a job is closed by a later run", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const botId = await pushBot(user.id);
  const at = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const left = await insertProposed(user.id, botId, { at, status: "RUNNING" });
  const claimed = await insertProposed(user.id, botId, { at, status: "RUNNING" });
  await db.pg.query("UPDATE bot_wakeups SET updated_at = now() - interval '46 minutes' WHERE id = $1", [left]);
  await db.pg.query("UPDATE bot_wakeups SET updated_at = now() - interval '5 minutes' WHERE id = $1", [claimed]);
  await runProposedFollowups(ctxFor(user));
  const { rows } = await db.pg.query("SELECT id, status, reason FROM bot_wakeups WHERE id = ANY($1::uuid[])", [[left, claimed]]);
  const state = new Map(rows.map((row) => [String(row.id), [row.status, row.reason]]));
  assert.deepEqual(state.get(left), ["FAILED", "error"]);
  assert.equal(state.get(claimed)?.[0], "RUNNING");
});
