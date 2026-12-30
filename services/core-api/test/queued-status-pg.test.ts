// The queue position a queued run's status carries, on a migrated Postgres (BILLING_PG_URL). The bot state view
// defines it (bot_state_v.job_ahead, 0068); the status row counts that number without reading the view.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import type { Json, JsonObject } from "../src/json.ts";
import { QUEUED_STATUS } from "../src/ai-jobs.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg, Person } from '../test-support/bots-pg.ts';

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

type StatusPayload = { text: string; phase: string; since: string; ahead: number };
type Compared = {
  old_ko: StatusPayload; new_ko: StatusPayload; old_en: StatusPayload; new_en: StatusPayload; old_held: StatusPayload; new_held: StatusPayload;
};
const isStatus = (value: Json | undefined): value is StatusPayload =>
  typeof value === "object" && value !== null && !Array.isArray(value)
  && typeof value.text === "string" && typeof value.phase === "string" && typeof value.since === "string" && typeof value.ahead === "number";
const isCompared = (value: unknown): value is Compared => isJsonObject(value)
  && isStatus(value.old_ko) && isStatus(value.new_ko) && isStatus(value.old_en) && isStatus(value.new_en) && isStatus(value.old_held) && isStatus(value.new_held);

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Answer = { status: number; data: JsonObject; list: Array<Json> };

const call = async (user: Person, method: string, path: string, body?: unknown): Promise<Answer> => {
  const env: CoreEnv = { APP_ENV: "development", DEV_AUTH_TOKEN: "dev", DEV_USER_ID: user.id, QUEUE_BACKEND: "redis" };
  const res = await handle(new Request("https://core.example/api/v1" + path, {
    method,
    headers: {
      authorization: "Bearer dev",
      "content-type": "application/json",
      ...(method === "POST" ? { "idempotency-key": crypto.randomUUID() } : undefined),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { query: db!.pg.query, transaction: db!.pg.transaction, now: () => new Date() });
  const json = await jsonOf<{ data?: Json }>(res);
  return { status: res.status, data: isJsonObject(json.data) ? json.data : {}, list: Array.isArray(json.data) ? json.data : [] };
};

const queuedStatus = async (send: Answer): Promise<JsonObject> => {
  const result = send.data.result;
  const value = isJsonObject(result) ? result.value : undefined;
  assert.ok(isJsonObject(value));
  const jobId = String(value.jobId);
  const rows = (await db!.pg.query("SELECT payload FROM chat_events WHERE job_id = $1::uuid AND type = 'status'", [jobId])).rows;
  assert.equal(rows.length, 1);
  const payload = rows[0].payload;
  assert.ok(isJsonObject(payload));
  return payload;
};

test("a queued run's status says the queue position the bot list says, and 0 outside a bot thread", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bots: Array<string> = [];
  for (const company of ["모아페이", "누리클라우드"]) {
    const made = await call(user, "POST", "/bots", { postingId: await db.posting(company) });
    assert.equal(made.status, 201);
    bots.push(String(made.data.id));
  }

  const statuses: Array<JsonObject> = [];
  for (const bot of bots) {
    const sent = await call(user, "POST", `/bots/${bot}/messages/stream`, { text: "공고 봐 줘" });
    assert.equal(sent.status, 202);
    statuses.push(await queuedStatus(sent));
  }
  const listed = (await call(user, "GET", "/bots")).list;
  const activity = (bot: string) => {
    const item = listed.find((entry) => isJsonObject(entry) && entry.id === bot);
    return isJsonObject(item) ? item.activity : undefined;
  };

  assert.deepEqual(statuses.map((status) => status.ahead), [0, 1]);
  bots.forEach((bot, index) => {
    const { text: _text, ...run } = statuses[index];
    assert.deepEqual(activity(bot), run, "the stream and the list read one definition");
  });

  const web = await call(user, "POST", "/conversations", { title: "웹 대화" });
  assert.equal(web.status, 201);
  const sent = await call(user, "POST", `/conversations/${String(web.data.id)}/messages`, { text: "안녕" });
  assert.equal(sent.status, 202);
  assert.equal((await queuedStatus(sent)).ahead, 0);
});

test("a FREE chat over the depth limit is not held back, and shows its place in the line", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const crowd = await db.person("FREE");
  const user = await db.person("FREE");
  // One more than the 20 a FREE send may find waiting. Removed at once: the count is over every user.
  await db.pg.query(
    "INSERT INTO ai_jobs (id, type, queue, user_id, max_attempts, payload) SELECT gen_random_uuid(), 'chat', 'q:chat', $1::uuid, 1, '{}' FROM generate_series(1, 21)",
    [crowd.id]);
  try {
    const sends = [
      await call(user, "POST", "/bots/push/messages/stream", { text: "하나" }),
      await call(user, "POST", "/bots/push/messages/stream", { text: "둘" }),
    ];
    assert.deepEqual(sends.map((send) => send.status), [202, 202]);
    const second = await queuedStatus(sends[1]);
    assert.deepEqual([second.text, second.ahead], ["앞에 1개 대기", 1]);
    const jobs = await db.pg.query("SELECT run_after <= now() AS due FROM ai_jobs WHERE user_id = $1::uuid", [user.id]);
    assert.deepEqual(jobs.rows, [{ due: true }, { due: true }], "the dispatcher puts a due job on the stream");
  } finally {
    await db.pg.query("DELETE FROM ai_jobs WHERE user_id = $1::uuid", [crowd.id]);
  }
});

// The statement the status row used before it stopped reading bot_state_v. Kept as text so the new one is
// compared with it, not with a copy that could drift with the code.
const OLD_QUEUED_STATUS = (langParam: string, inLine = "j.run_after > now()") => `jsonb_build_object(
    'text', CASE WHEN ${inLine}
      AND COALESCE((SELECT v.job_ahead FROM bot_state_v v
        WHERE v.user_id = j.user_id AND v.thread_id = j.conversation_id AND v.job_id = j.id), 0) > 0
      THEN CASE WHEN ${langParam} = 'en'
        THEN (SELECT v.job_ahead FROM bot_state_v v
          WHERE v.user_id = j.user_id AND v.thread_id = j.conversation_id AND v.job_id = j.id) || ' ahead of you'
        ELSE '앞에 ' || (SELECT v.job_ahead FROM bot_state_v v
          WHERE v.user_id = j.user_id AND v.thread_id = j.conversation_id AND v.job_id = j.id) || '개 대기' END
      ELSE CASE WHEN ${langParam} = 'en' THEN 'Waiting' ELSE '대기 중' END END,
    'phase', 'queued',
    'since', to_char(j.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'ahead', COALESCE((SELECT v.job_ahead FROM bot_state_v v
      WHERE v.user_id = j.user_id AND v.thread_id = j.conversation_id AND v.job_id = j.id), 0))`;

const at = (n: number) => `2026-10-01T00:00:0${n}.000Z`;

test("the queued status matches the view for a thread, a line, a deleted bot and a company", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const chat = async (userId: string, conversationId: string | null, status: string, when: string, type = "chat"): Promise<string> => {
    const id = crypto.randomUUID();
    await db!.pg.query(
      `INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, created_at)
       VALUES ($1::uuid, $2, 'q:chat', $3::uuid, $4, 3, '{}', $5::uuid, $6::timestamptz)`,
      [id, type, userId, status, conversationId, when]);
    return id;
  };
  const threadOf = async (userId: string, deleted = false): Promise<string> => {
    const botId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    await db!.pg.query(
      "INSERT INTO bots (id, user_id, kind, display_name, deleted_at) VALUES ($1::uuid, $2::uuid, 'push', '모아페이', CASE WHEN $3::boolean THEN now() END)",
      [botId, userId, deleted]);
    await db!.pg.query(
      "INSERT INTO conversations (id, user_id, title, bot_id) VALUES ($1::uuid, $2::uuid, '봇', $3::uuid)",
      [conversationId, userId, botId]);
    return conversationId;
  };
  const bare = async (userId: string): Promise<string> => {
    const id = crypto.randomUUID();
    await db!.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, '웹')", [id, userId]);
    return id;
  };
  const line = async (older: number, olderStatus = "QUEUED"): Promise<string> => {
    const user = await db!.person("PRO");
    const conversationId = await threadOf(user.id);
    for (let i = 0; i < older; i += 1) {await chat(user.id, conversationId, olderStatus, at(i));}
    return chat(user.id, conversationId, "QUEUED", at(older));
  };
  const userOf = async (): Promise<Person> => db!.person("PRO");

  const newer = await (async () => {
    const user = await userOf();
    const home = await threadOf(user.id);
    await chat(user.id, home, "QUEUED", at(0));
    const target = await chat(user.id, home, "QUEUED", at(1));
    await chat(user.id, home, "QUEUED", at(2));
    return target;
  })();
  const deleted = await (async () => {
    const user = await userOf();
    const dead = await threadOf(user.id, true);
    const live = await threadOf(user.id);
    await chat(user.id, live, "QUEUED", at(0));
    return chat(user.id, dead, "QUEUED", at(1));
  })();
  const none = await (async () => {
    const user = await userOf();
    const live = await threadOf(user.id);
    const web = await bare(user.id);
    await chat(user.id, live, "QUEUED", at(0));
    return chat(user.id, web, "QUEUED", at(1));
  })();
  const company = await (async () => {
    const boss = await db.employer("누리클라우드", `nuri-${crypto.randomUUID()}@test.example`);
    const personal = await threadOf(boss.id);
    const id = crypto.randomUUID();
    await db.pg.query(
      "INSERT INTO conversations (id, user_id, company_id, title) VALUES ($1::uuid, $2::uuid, $3::uuid, '회사')",
      [id, boss.id, boss.companyId]);
    await chat(boss.id, personal, "QUEUED", at(0));
    return chat(boss.id, id, "QUEUED", at(1), "employer_ai");
  })();

  const cases: Array<[string, number]> = [
    [await line(0), 0],
    [await line(2), 2],
    [await line(3), 3],
    [await line(1, "RUNNING"), 1],
    [newer, 0],
    [deleted, 0],
    [none, 0],
    [company, 0],
  ];
  for (const [jobId, ahead] of cases) {
    const raw: unknown = await db.pg.transaction!(async (q) => (await q(
      `SELECT ${OLD_QUEUED_STATUS("'ko'", "true")} AS old_ko, ${QUEUED_STATUS("'ko'", "true")} AS new_ko,
              ${OLD_QUEUED_STATUS("'en'", "true")} AS old_en, ${QUEUED_STATUS("'en'", "true")} AS new_en,
              ${OLD_QUEUED_STATUS("'ko'", "false")} AS old_held, ${QUEUED_STATUS("'ko'", "false")} AS new_held
       FROM ai_jobs j WHERE j.id = $1::uuid`,
      [jobId])).rows[0]);
    assert.ok(isCompared(raw));
    const compared = raw;
    assert.deepEqual(compared.new_ko, compared.old_ko, jobId);
    assert.deepEqual(compared.new_en, compared.old_en, jobId);
    assert.deepEqual(compared.new_held, compared.old_held, jobId);
    assert.equal(compared.new_ko.ahead, ahead, jobId);
    assert.equal(compared.new_ko.text, ahead > 0 ? `앞에 ${ahead}개 대기` : "대기 중", jobId);
    assert.equal(compared.new_en.text, ahead > 0 ? `${ahead} ahead of you` : "Waiting", jobId);
    assert.equal(compared.new_held.text, "대기 중", jobId);
    assert.equal(compared.new_ko.phase, "queued");
  }
});
