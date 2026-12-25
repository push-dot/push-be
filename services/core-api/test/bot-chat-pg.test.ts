// The bot chat routes of core on a migrated Postgres (BILLING_PG_URL). Sign-in is the dev token, so every
// statement runs for real: the thread's unique index, the cascades and the queued row are rules of the schema.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { enqueueResumeJob } from "../src/ai-jobs.ts";
import type { Query, Row } from "../src/db.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv } from '../src/handler.ts';
import { uuid5Url } from "../src/http.ts";
import type { Json, JsonObject } from "../src/json.ts";
import { botsPg } from '../test-support/bots-pg.ts';
import type { BotsPg, Person } from '../test-support/bots-pg.ts';

// Test data comes from JSON bodies and rows; the round trip types it without an assertion.
const viaJson = <T>(value: unknown): T => {
  const out: T = JSON.parse(JSON.stringify(value) ?? "null");
  return out;
};

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

type Answer = { status: number; data: JsonObject; error?: { code: string; details: JsonObject | null } };

const envFor = (user: Person): CoreEnv => ({ APP_ENV: "development", DEV_AUTH_TOKEN: "dev", DEV_USER_ID: user.id, QUEUE_BACKEND: "redis", MANAGED_AI: "1" });

const call = async (user: Person, method: string, path: string, body?: unknown, run: Query = db!.pg.query, key: string = crypto.randomUUID(), extra: Record<string, string> = {}): Promise<Answer> => {
  const res = await handle(new Request("https://core.example/api/v1" + path, {
    method,
    headers: method === "POST"
      ? { authorization: "Bearer dev", "content-type": "application/json", "idempotency-key": key, ...extra }
      : { authorization: "Bearer dev", "content-type": "application/json", ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), envFor(user), { query: run, transaction: db!.pg.transaction, now: () => new Date() });
  const json = await readJson<{ data?: JsonObject; error?: Answer["error"] }>(res);
  return { status: res.status, data: json.data ?? {}, error: json.error };
};

const rows = async (sql: string, params: Array<unknown>): Promise<Array<Row>> => (await db!.pg.query(sql, params)).rows;

const companyBot = async (user: Person, company: string): Promise<{ id: string; postingId: string }> => {
  const postingId = await db!.posting(company);
  const bot = await call(user, "POST", "/bots", { postingId });
  assert.equal(bot.status, 201);
  return { id: String(bot.data.id), postingId };
};

const threadsOf = (botId: string) => rows("SELECT id, user_id, title, company_id, posting_id FROM conversations WHERE bot_id = $1::uuid", [botId]);

const jobIdOf = (answer: Answer): string => String((viaJson<{ value: { jobId: string } }>(answer.data.result)).value.jobId);

const statusRows = (jobId: string) => rows(
  `SELECT e.payload, to_char(j.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS queued_at
   FROM chat_events e JOIN ai_jobs j ON j.id = e.job_id WHERE e.job_id = $1::uuid AND e.type = 'status'`, [jobId]);

const seedCard = async (user: Person, thread: string): Promise<string> => {
  const id = crypto.randomUUID();
  await db!.pg.query(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options, tool_name, tool_args)
     VALUES ($1::uuid, $2::uuid, 'TOOL_ACTION', $1::uuid, 'h', 'PENDING', $3::uuid, '지원할까요?', $4::jsonb, 'apply_to_posting', '{}')`,
    [id, user.id, thread, JSON.stringify([{ id: "approve", label: "지원" }, { id: "reject", label: "취소" }])]);
  return id;
};

test("two sends at once to a new bot create one thread", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "모아페이");
  assert.deepEqual(await threadsOf(bot.id), [], "a bot has no thread before its first send");

  const sends = await Promise.all(["첫 번째", "두 번째"].map((text) => call(user, "POST", `/bots/${bot.id}/messages/stream`, { text })));

  assert.deepEqual(sends.map((send) => send.status), [202, 202]);
  const threads = await threadsOf(bot.id);
  assert.deepEqual(threads.map(({ id: _id, ...thread }) => thread),
    [{ user_id: user.id, title: "모아페이", company_id: null, posting_id: bot.postingId }]);
  const messages = await rows("SELECT text FROM messages WHERE conversation_id = $1::uuid ORDER BY text", [threads[0].id]);
  assert.deepEqual(messages.map((message) => message.text), ["두 번째", "첫 번째"]);
});

test("the Push Bot takes a send before it was ever listed", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  assert.equal((await call(user, "POST", "/bots/push/messages/stream", { text: "안녕" })).status, 202);
  const thread = await rows("SELECT b.kind FROM conversations c JOIN bots b ON b.id = c.bot_id WHERE c.user_id = $1::uuid", [user.id]);
  assert.deepEqual(thread, [{ kind: "push" }]);
});

test("a send stores its attachments with their titles and hands them to the run", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const other = await db.person("PRO");
  const bot = await companyBot(user, "Attach");
  const [file, document, link, foreignFile, archived, deletedLink] = Array.from({ length: 6 }, () => crypto.randomUUID());
  await pg.query(
    `INSERT INTO sources (id, user_id, file_name, mime_type, size, sha256, path)
     VALUES ($1::uuid, $2::uuid, '김서준_이력서.pdf', 'application/pdf', 1, 'x', 'p'), ($3::uuid, $4::uuid, 'theirs.pdf', 'application/pdf', 1, 'x', 'p')`,
    [file, user.id, foreignFile, other.id]);
  await pg.query(
    `INSERT INTO documents (id, user_id, title, kind, template, status)
     VALUES ($1::uuid, $3::uuid, '백엔드 이력서', 'RESUME', 'SIMPLE', 'DRAFT'), ($2::uuid, $3::uuid, '옛 이력서', 'RESUME', 'SIMPLE', 'ARCHIVED')`,
    [document, archived, user.id]);
  await pg.query(
    `INSERT INTO user_links (id, user_id, kind, url, title, deleted_at)
     VALUES ($1::uuid, $3::uuid, 'github', 'https://github.com/seojun', '', NULL), ($2::uuid, $3::uuid, 'blog', 'https://blog.example/gone', '블로그', now())`,
    [link, deletedLink, user.id]);
  const refs = [{ kind: "file", id: file }, { kind: "document", id: document }, { kind: "posting", id: bot.postingId }, { kind: "link", id: link }];

  const sent = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "이 자료로 봐 줘", attachments: [...refs, refs[0]] });

  assert.equal(sent.status, 202);
  const [message] = await rows("SELECT attachments FROM messages WHERE user_id = $1::uuid AND role = 'USER'", [user.id]);
  assert.deepEqual(message.attachments, [
    { kind: "file", id: file, title: "김서준_이력서.pdf" },
    { kind: "document", id: document, title: "백엔드 이력서" },
    { kind: "posting", id: bot.postingId, title: "Attach · Backend" },
    { kind: "link", id: link, title: "https://github.com/seojun" },
  ]);
  const [job] = await rows("SELECT payload->'context' AS context FROM ai_jobs WHERE id = $1::uuid", [jobIdOf(sent)]);
  assert.deepEqual(job.context, {
    documentId: document, versionId: null, evidenceIds: [file], postingId: bot.postingId, urls: ["https://github.com/seojun"],
  });

  const fresh = await companyBot(user, "Gone");
  for (const gone of [{ kind: "file", id: foreignFile }, { kind: "document", id: archived }, { kind: "link", id: deletedLink }]) {
    const refused = await call(user, "POST", `/bots/${fresh.id}/messages/stream`, { text: "봐 줘", attachments: [refs[0], gone] });
    assert.deepEqual([refused.status, refused.error?.code, refused.error?.details], [409, "ATTACHMENT_GONE", gone], gone.kind);
  }
  const tooMany = await call(user, "POST", `/bots/${fresh.id}/messages/stream`,
    { text: "봐 줘", attachments: Array.from({ length: 11 }, () => ({ kind: "file", id: crypto.randomUUID() })) });
  assert.deepEqual([tooMany.status, tooMany.error?.details], [400, { field: "attachments" }]);
  const unknownKey = await call(user, "POST", `/bots/${fresh.id}/messages/stream`, { text: "봐 줘", context: { evidenceIds: [file] } });
  assert.equal(unknownKey.status, 400);
  assert.deepEqual(await threadsOf(fresh.id), [], "a refused send creates no thread");
});

test("an English send stores its language and a card answer carries it", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const sent = await call(user, "POST", "/bots/push/messages/stream", { text: "안녕" }, db.pg.query, crypto.randomUUID(), { "accept-language": "en-US" });
  assert.equal(sent.status, 202);
  const [job] = await rows("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [jobIdOf(sent)]);
  assert.equal(viaJson<{ lang: string }>(job.payload).lang, "en");

  const [thread] = await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [user.id]);
  const url = new URL("https://core.example/");
  const resumed = await enqueueResumeJob({
    request: new Request(url), env: envFor(user), rid: "test", url, now: new Date(),
    user: {
      id: user.id, displayName: "", locale: "ko", email: "", provider: "dev", plan: "FREE", subscriptionStatus: "NONE",
      stripeCustomerId: null, periodEndsAt: null, createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
    }, deps: { query: db.pg.query, transaction: db.pg.transaction },
  }, { conversationId: String(thread.id), userId: user.id, payload: { resume: { approvalId: crypto.randomUUID(), optionId: "approve" } } });
  const [answer] = await rows("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [resumed]);
  assert.equal(viaJson<{ lang: string }>(answer.payload).lang, "en");
  const status = await statusRows(resumed);
  assert.equal(status.length, 1);
  assert.equal(viaJson<JsonObject>(status[0].payload).text, "Waiting");
});

test("a queued job starts with one status row that carries its phase, its start and the queue ahead", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const first = await call(user, "POST", "/bots/push/messages/stream", { text: "하나" });
  const second = await call(user, "POST", "/bots/push/messages/stream", { text: "둘" });

  for (const [send, ahead] of [[first, 0], [second, 1]] as const) {
    const status = await statusRows(jobIdOf(send));
    assert.equal(status.length, 1);
    assert.deepEqual(status[0].payload, { text: "대기 중", phase: "queued", ahead, since: status[0].queued_at });
  }

  const key = crypto.randomUUID();
  const sends = [await call(user, "POST", "/bots/push/messages/stream", { text: "셋" }, db.pg.query, key),
    await call(user, "POST", "/bots/push/messages/stream", { text: "셋" }, db.pg.query, key)];
  assert.equal(jobIdOf(sends[0]), jobIdOf(sends[1]), "the same send again is the same job");
  assert.equal((await statusRows(jobIdOf(sends[0]))).length, 1);
  assert.equal((await rows("SELECT 1 FROM messages WHERE user_id = $1::uuid AND text = '셋'", [user.id])).length, 1);

  const [thread] = await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [user.id]);
  const url = new URL("https://core.example/");
  const resumed = await enqueueResumeJob({
    request: new Request(url), env: envFor(user), rid: "test", url, now: new Date(),
    user: {
      id: user.id, displayName: "", locale: "ko", email: "", provider: "dev", plan: "FREE", subscriptionStatus: "NONE",
      stripeCustomerId: null, periodEndsAt: null, createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
    }, deps: { query: db.pg.query, transaction: db.pg.transaction },
  }, { conversationId: String(thread.id), userId: user.id, payload: { resume: { approvalId: crypto.randomUUID(), optionId: "approve" } } });
  const status = await statusRows(resumed);
  assert.deepEqual(status.map((row) => row.payload), [{ text: "대기 중", phase: "queued", ahead: 3, since: status[0].queued_at }]);
});

test("the same request key and text is the same send", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "SameKey");
  const key = crypto.randomUUID();

  const first = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "같은 질문" }, db.pg.query, key);
  const again = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "같은 질문" }, db.pg.query, key);

  assert.deepEqual([first.status, again.status], [202, 202]);
  assert.equal(jobIdOf(again), jobIdOf(first));
  const [thread] = await threadsOf(bot.id);
  assert.equal((await rows("SELECT 1 FROM messages WHERE conversation_id = $1::uuid", [thread.id])).length, 1);
});

test("a used request key with another text is refused and stores nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "OtherText");
  const key = crypto.randomUUID();
  const first = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "처음 질문" }, db.pg.query, key);
  assert.equal(first.status, 202);

  const conflict = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "다른 질문" }, db.pg.query, key);

  assert.deepEqual([conflict.status, conflict.error?.code], [409, "IDEMPOTENCY_CONFLICT"]);
  const [thread] = await threadsOf(bot.id);
  assert.equal((await rows("SELECT id FROM ai_jobs WHERE user_id = $1::uuid", [user.id])).length, 1);
  assert.deepEqual(await rows("SELECT text FROM messages WHERE conversation_id = $1::uuid", [thread.id]), [{ text: "처음 질문" }]);
});

test("a used request key on another bot's thread is refused", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const firstBot = await companyBot(user, "FirstThread");
  const otherBot = await companyBot(user, "OtherThread");
  const key = crypto.randomUUID();
  assert.equal((await call(user, "POST", `/bots/${firstBot.id}/messages/stream`, { text: "안녕" }, db.pg.query, key)).status, 202);

  const conflict = await call(user, "POST", `/bots/${otherBot.id}/messages/stream`, { text: "안녕" }, db.pg.query, key);

  assert.deepEqual([conflict.status, conflict.error?.code], [409, "IDEMPOTENCY_CONFLICT"]);
  assert.equal((await rows("SELECT id FROM ai_jobs WHERE user_id = $1::uuid", [user.id])).length, 1);
});

test("two sends at once with one request key make one job and one message", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "AtOnce");
  const key = crypto.randomUUID();
  const { pg } = db;

  const sends = await Promise.all(["하나", "둘"].map((text) =>
    call(user, "POST", `/bots/${bot.id}/messages/stream`, { text }, pg.query, key)));

  assert.deepEqual(sends.map((send) => send.status).sort((a, b) => a - b), [202, 409]);
  const [thread] = await threadsOf(bot.id);
  const messages = await rows("SELECT text FROM messages WHERE conversation_id = $1::uuid", [thread.id]);
  assert.equal(messages.length, 1);
  assert.ok(["하나", "둘"].includes(String(messages[0].text)));
  const [job] = await rows("SELECT payload->>'text' AS text FROM ai_jobs WHERE user_id = $1::uuid", [user.id]);
  assert.equal(job.text, messages[0].text);
});

test("two sends at once with one key and one text share one job", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "AtOnceSame");
  const key = crypto.randomUUID();
  const { pg } = db;

  const sends = await Promise.all([0, 1].map(() =>
    call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "같은 질문" }, pg.query, key)));

  assert.deepEqual(sends.map((send) => send.status), [202, 202]);
  assert.equal(jobIdOf(sends[0]), jobIdOf(sends[1]));
  const [thread] = await threadsOf(bot.id);
  assert.equal((await rows("SELECT 1 FROM messages WHERE conversation_id = $1::uuid", [thread.id])).length, 1);
});

test("without consent a send creates no thread and a card answer starts no run", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const stranger = await db.person("PRO", false);
  const refused = await call(stranger, "POST", "/bots/push/messages/stream", { text: "안녕" });
  assert.deepEqual([refused.status, refused.error?.code], [403, "CONSENT_REQUIRED"]);
  assert.deepEqual(await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [stranger.id]), []);

  const user = await db.person("PRO");
  await call(user, "POST", "/bots/push/messages/stream", { text: "지원해 줘" });
  const [thread] = await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [user.id]);
  const card = await seedCard(user, String(thread.id));
  await db.pg.query("UPDATE user_consents SET ai_transfer_at = NULL, ai_transfer_version = NULL WHERE user_id = $1::uuid", [user.id]);

  const answer = await call(user, "POST", `/bots/push/approvals/${card}`, { optionId: "approve" });

  assert.deepEqual([answer.status, answer.error?.code], [403, "CONSENT_REQUIRED"]);
  assert.deepEqual(await rows("SELECT status FROM approvals WHERE id = $1::uuid", [card]), [{ status: "PENDING" }]);
  assert.equal((await rows("SELECT id FROM ai_jobs WHERE user_id = $1::uuid", [user.id])).length, 1, "only the send's job");
});

test("a send with the AI transfer but reference data off is allowed", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query("UPDATE user_consents SET reference_data = false WHERE user_id = $1::uuid", [user.id]);

  const sent = await call(user, "POST", "/bots/push/messages/stream", { text: "안녕" });

  assert.equal(sent.status, 202);
});

test("a send with the read switch off is refused like a send without consent, and nothing starts", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query("INSERT INTO user_settings (user_id, allow_ai_read_my_files) VALUES ($1::uuid, false)", [user.id]);

  const refused = await call(user, "POST", "/bots/push/messages/stream", { text: "안녕" });

  assert.deepEqual([refused.status, refused.error?.code], [403, "CONSENT_REQUIRED"]);
  assert.deepEqual(await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [user.id]), []);
  assert.deepEqual(await rows("SELECT id FROM ai_jobs WHERE user_id = $1::uuid", [user.id]), []);

  await db.pg.query("UPDATE user_settings SET allow_ai_read_my_files = true WHERE user_id = $1::uuid", [user.id]);
  assert.equal((await call(user, "POST", "/bots/push/messages/stream", { text: "안녕" })).status, 202);
});

test("a card is answered by bot, and the answer names no job", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const empty = await companyBot(user, "NoThread");
  assert.equal((await call(user, "POST", `/bots/${empty.id}/approvals/${crypto.randomUUID()}`, { optionId: "approve" })).status, 404);

  const bot = await companyBot(user, "Card");
  await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "지원해 줘" });
  const [thread] = await threadsOf(bot.id);
  const card = await seedCard(user, String(thread.id));
  const elsewhere = await call(user, "POST", `/bots/push/approvals/${card}`, { optionId: "approve" });
  assert.equal(elsewhere.status, 404, "a card of another bot's thread");

  const answer = await call(user, "POST", `/bots/${bot.id}/approvals/${card}`, { optionId: "approve" });

  assert.deepEqual([answer.status, answer.data], [202, { id: card, status: "APPROVED", optionId: "approve" }]);
  const resumed = await rows("SELECT payload->'resume' AS resume FROM ai_jobs WHERE conversation_id = $1::uuid AND payload ? 'resume'", [thread.id]);
  assert.deepEqual(resumed, [{ resume: { approvalId: card, optionId: "approve" } }]);
  const again = await call(user, "POST", `/bots/${bot.id}/approvals/${card}`, { optionId: "approve" });
  assert.deepEqual([again.status, again.error?.code], [409, "APPROVAL_ALREADY_RESOLVED"]);
});

test("a loop guard answer enqueues a resume job with the picked option", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "Loop");
  await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "지원해 줘" });
  const [thread] = await threadsOf(bot.id);
  const card = crypto.randomUUID();
  await db.pg.query(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options)
     VALUES ($1::uuid, $2::uuid, 'LOOP_GUARD', $1::uuid, 'h', 'PENDING', $3::uuid, '같은 작업을 반복하고 있어서 멈췄어요', $4::jsonb)`,
    [card, user.id, thread.id, JSON.stringify([
      { id: "retry_other", label: "다른 방법으로 다시 해 줘" },
      { id: "stop", label: "여기서 멈춰" },
    ])]);

  const answer = await call(user, "POST", `/bots/${bot.id}/approvals/${card}`, { optionId: "retry_other" });

  assert.equal(answer.status, 202);
  assert.equal(answer.data.id, card);
  assert.equal(answer.data.status, "APPROVED");
  assert.equal(answer.data.optionId, "retry_other");
  const resumed = await rows(
    "SELECT payload->'resume' AS resume FROM ai_jobs WHERE conversation_id = $1::uuid AND payload ? 'resume'",
    [thread.id]);
  assert.deepEqual(resumed, [{ resume: { approvalId: card, optionId: "retry_other" } }]);
});

// The bot is deleted from another session just before the named statement of the send runs.
const CUTS: Array<[name: string, before: RegExp]> = [
  ["before its thread is made", /^INSERT INTO conversations/],
  ["after its thread is made", /^SELECT c\.id, c\.company_id, co\.plan AS company_plan/],
  ["before its job is queued", /^SELECT count\(\*\)::int AS n FROM ai_jobs WHERE queue/],
  ["after its job is queued", /^WITH conv AS/],
];

for (const [name, before_] of CUTS) {
  test(`a send whose bot is deleted ${name} answers 404 and leaves no row`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const { pg } = db;
    const user = await db.person("PRO");
    const bot = await companyBot(user, `Race ${name}`);
    let cut = false;
    const run: Query = async (sql, params) => {
      if (!cut && before_.test(sql.trim())) {
        cut = true;
        await pg.query("DELETE FROM bots WHERE id = $1::uuid", [bot.id]);
      }
      return pg.query(sql, params);
    };

    const sent = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "이 공고에 맞춰 줘" }, run);

    assert.equal(cut, true, "the send reached the statement");
    assert.deepEqual([sent.status, sent.error?.code], [404, "NOT_FOUND"]);
    for (const table of ["conversations", "messages", "ai_jobs", "credit_reservations"]) {
      assert.deepEqual(await rows(`SELECT 1 FROM ${table} WHERE user_id = $1::uuid`, [user.id]), [], table);
    }
  });
}

const sendTurn = async (user: Person, botId: string, text = "질문"): Promise<string> => {
  const sent = await call(user, "POST", `/bots/${botId}/messages/stream`, { text });
  assert.equal(sent.status, 202);
  return jobIdOf(sent);
};

const retryTurn = (user: Person, botId: string, turnId: string, body: unknown = {}) =>
  call(user, "POST", `/bots/${botId}/turns/${turnId}/retry`, body);

test("a DONE turn with tool rows and no answer runs again in place", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "RetryDone");
  const jobId = await sendTurn(user, bot.id);
  const [thread] = await threadsOf(bot.id);
  await db.pg.query("UPDATE ai_jobs SET status = 'DONE', updated_at = now() WHERE id = $1::uuid", [jobId]);
  await db.pg.query(
    "INSERT INTO chat_events (job_id, type, payload) VALUES ($1::uuid, 'tool', $2::jsonb), ($1::uuid, 'token', $3::jsonb)",
    [jobId, JSON.stringify({ name: "get_posting" }), JSON.stringify({ text: "부분" })]);
  const [oldLast] = await rows("SELECT COALESCE(MAX(id), 0) AS id FROM chat_events WHERE job_id = $1::uuid", [jobId]);

  const retried = await retryTurn(user, bot.id, jobId);

  assert.deepEqual([retried.status, retried.data], [202, { turnId: jobId, status: "PENDING" }]);
  const [job] = await rows("SELECT status, attempts FROM ai_jobs WHERE id = $1::uuid", [jobId]);
  assert.deepEqual(job, { status: "QUEUED", attempts: 0 });
  assert.deepEqual(
    await rows("SELECT role, text FROM messages WHERE conversation_id = $1::uuid", [thread.id]),
    [{ role: "USER", text: "질문" }]);
  assert.deepEqual(
    (await rows("SELECT type FROM chat_events WHERE job_id = $1::uuid ORDER BY id", [jobId])).map((event) => event.type),
    ["status", "tool", "status"]);

  await db.pg.query("UPDATE ai_jobs SET status = 'DONE', updated_at = now() WHERE id = $1::uuid", [jobId]);
  const terminal = await rows(
    "SELECT id, type FROM chat_events WHERE job_id = $1::uuid AND type IN ('done', 'error', 'cancelled')", [jobId]);
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].type, "done");
  assert.ok(Number(terminal[0].id) > Number(oldLast.id));
});

test("a FAILED turn with the fixed text runs again without the old text or error", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "RetryFailed");
  const jobId = await sendTurn(user, bot.id);
  const [thread] = await threadsOf(bot.id);
  const assistantId = await uuid5Url(`push:chat:${jobId}:assistant`);
  const operationId = await uuid5Url(`push:chat:${jobId}:op`);
  await db.pg.query(
    "INSERT INTO operations (id, user_id, type, status, created_at, updated_at) VALUES ($1::uuid, $2::uuid, 'CHAT_MESSAGE', 'FAILED', now(), now())",
    [operationId, user.id]);
  await db.pg.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, text, operation_id, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'ASSISTANT', '잠시 문제가 있었어요. 다시 시도해 주세요.', $4::uuid, now())",
    [assistantId, user.id, thread.id, operationId]);
  await db.pg.query(
    "INSERT INTO ai_usage (id, user_id, operation_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status, created_at, job_id) VALUES ($1::uuid, $2::uuid, $3::uuid, 'OPENROUTER', 'm', true, 1, 1, 1000, 'SETTLED', now(), $4::uuid)",
    [crypto.randomUUID(), user.id, operationId, jobId]);
  await db.pg.query(
    "UPDATE credit_reservations SET status = 'RELEASED', settled_micro = 1000, updated_at = now() WHERE job_id = $1::uuid",
    [jobId]);
  await db.pg.query(
    "UPDATE ai_jobs SET status = 'FAILED', error = $2::jsonb, updated_at = now() WHERE id = $1::uuid",
    [jobId, JSON.stringify({ message: "failed" })]);
  await db.pg.query("INSERT INTO chat_events (job_id, type, payload) VALUES ($1::uuid, 'token', $2::jsonb)",
    [jobId, JSON.stringify({ text: "잠시 문제가" })]);

  const retried = await retryTurn(user, bot.id, jobId);

  assert.equal(retried.status, 202);
  assert.deepEqual(
    await rows("SELECT role, text FROM messages WHERE conversation_id = $1::uuid", [thread.id]),
    [{ role: "USER", text: "질문" }]);
  assert.deepEqual(await rows("SELECT id FROM operations WHERE id = $1::uuid", [operationId]), []);
  const [usage] = await rows("SELECT operation_id, cost_micro_credits FROM ai_usage WHERE job_id = $1::uuid", [jobId]);
  assert.deepEqual(usage, { operation_id: null, cost_micro_credits: "1000" });
  const events = await rows("SELECT type, payload FROM chat_events WHERE job_id = $1::uuid ORDER BY id", [jobId]);
  assert.deepEqual(events.map((event) => event.type), ["status", "status"]);
  assert.equal(events.some((event) => String(event.payload).includes("다시 시도해 주세요")), false);
  const [reservation] = await rows("SELECT status, settled_micro FROM credit_reservations WHERE job_id = $1::uuid", [jobId]);
  assert.deepEqual(reservation, { status: "RESERVED", settled_micro: null });
});

test("an answered turn, a card, and a cancelled turn refuse to run again", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const answeredBot = await companyBot(user, "Answered");
  const answeredJob = await sendTurn(user, answeredBot.id);
  const [answeredThread] = await threadsOf(answeredBot.id);
  const assistantId = await uuid5Url(`push:chat:${answeredJob}:assistant`);
  await db.pg.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, text, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'ASSISTANT', '답변', now())",
    [assistantId, user.id, answeredThread.id]);
  await db.pg.query("UPDATE ai_jobs SET status = 'DONE', updated_at = now() WHERE id = $1::uuid", [answeredJob]);
  const answered = await retryTurn(user, answeredBot.id, answeredJob);
  assert.deepEqual([answered.status, answered.error?.code], [409, "TURN_ANSWERED"]);

  const cardBot = await companyBot(user, "CardTurn");
  const cardJob = await sendTurn(user, cardBot.id);
  await db.pg.query("INSERT INTO chat_events (job_id, type, payload) VALUES ($1::uuid, 'choice', '{}'::jsonb)", [cardJob]);
  await db.pg.query("UPDATE ai_jobs SET status = 'DONE', updated_at = now() WHERE id = $1::uuid", [cardJob]);
  const card = await retryTurn(user, cardBot.id, cardJob);
  assert.deepEqual([card.status, card.error?.code], [409, "TURN_ANSWERED"]);

  const cancelledBot = await companyBot(user, "CancelledTurn");
  const cancelledJob = await sendTurn(user, cancelledBot.id);
  await db.pg.query("UPDATE ai_jobs SET status = 'CANCELLED', updated_at = now() WHERE id = $1::uuid", [cancelledJob]);
  const cancelled = await retryTurn(user, cancelledBot.id, cancelledJob);
  assert.deepEqual([cancelled.status, cancelled.error?.code], [409, "TURN_CANCELLED"]);
});

test("an older turn and another user's bot are refused", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "Older");
  const older = await sendTurn(user, bot.id, "첫 질문");
  await sendTurn(user, bot.id, "둘째 질문");
  await db.pg.query("UPDATE ai_jobs SET status = 'DONE', updated_at = now() WHERE id = $1::uuid", [older]);

  const refused = await retryTurn(user, bot.id, older);
  assert.deepEqual([refused.status, refused.error?.code], [409, "TURN_NOT_LATEST"]);

  const stranger = await db.person("PRO");
  const foreign = await retryTurn(stranger, bot.id, older);
  assert.deepEqual([foreign.status, foreign.error?.code], [404, "NOT_FOUND"]);
});

test("two retries at once give one 202, one 200, one outbox row and one reservation", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { pg } = db;
  const user = await db.person("PRO");
  const bot = await companyBot(user, "RetryAtOnce");
  const jobId = await sendTurn(user, bot.id);
  await pg.query("UPDATE ai_jobs SET status = 'FAILED', updated_at = now() WHERE id = $1::uuid", [jobId]);
  await pg.query("DELETE FROM outbox WHERE job_id = $1::uuid", [jobId]);

  const both = await Promise.all([retryTurn(user, bot.id, jobId), retryTurn(user, bot.id, jobId)]);

  assert.deepEqual(both.map((answer) => answer.status).sort((a, b) => a - b), [200, 202]);
  assert.deepEqual(both.find((answer) => answer.status === 200)?.data, { turnId: jobId, status: "PENDING" });
  assert.equal((await rows("SELECT id FROM outbox WHERE job_id = $1::uuid", [jobId])).length, 1);
  assert.equal((await rows("SELECT job_id FROM credit_reservations WHERE job_id = $1::uuid", [jobId])).length, 1);
});

test("a turn refused only because other turns hold the credits says so", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "RunningTurns");
  const jobId = await sendTurn(user, bot.id);
  const [{ left }] = await rows(
    "SELECT balance_after AS left FROM billing_ledger WHERE user_id = $1::uuid ORDER BY seq DESC LIMIT 1", [user.id]);
  await db.pg.query("UPDATE credit_reservations SET amount_micro = $2::bigint WHERE job_id = $1::uuid", [jobId, String(left)]);

  const refused = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "질문" });

  assert.deepEqual([refused.status, refused.error?.code], [402, "INSUFFICIENT_CREDITS"]);
  assert.match(JSON.stringify(refused.error), /"reason":"RUNNING_TURNS"/);
});

test("a short balance refuses the retry and changes nothing", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "ShortBalance");
  const jobId = await sendTurn(user, bot.id);
  await db.pg.query("UPDATE ai_jobs SET status = 'FAILED', updated_at = now() WHERE id = $1::uuid", [jobId]);
  await db.pg.query(
    "UPDATE credit_reservations SET status = 'RELEASED', amount_micro = 1_000_000_000_000, updated_at = now() WHERE job_id = $1::uuid",
    [jobId]);
  const [before] = await rows("SELECT count(*)::int AS n FROM chat_events WHERE job_id = $1::uuid", [jobId]);

  const refused = await retryTurn(user, bot.id, jobId);

  assert.deepEqual([refused.status, refused.error?.code], [402, "INSUFFICIENT_CREDITS"]);
  const [job] = await rows("SELECT status FROM ai_jobs WHERE id = $1::uuid", [jobId]);
  assert.deepEqual(job, { status: "FAILED" });
  const [reservation] = await rows("SELECT status, amount_micro FROM credit_reservations WHERE job_id = $1::uuid", [jobId]);
  assert.deepEqual(reservation, { status: "RELEASED", amount_micro: "1000000000000" });
  const [after] = await rows("SELECT count(*)::int AS n FROM chat_events WHERE job_id = $1::uuid", [jobId]);
  assert.deepEqual(after, before);
});

test("an active turn answers 200 with its transcript status", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "ActiveTurn");
  const jobId = await sendTurn(user, bot.id);

  const pending = await retryTurn(user, bot.id, jobId, undefined);
  assert.deepEqual([pending.status, pending.data], [200, { turnId: jobId, status: "PENDING" }]);

  await db.pg.query("UPDATE ai_jobs SET status = 'RUNNING', updated_at = now() WHERE id = $1::uuid", [jobId]);
  const running = await retryTurn(user, bot.id, jobId);
  assert.deepEqual([running.status, running.data], [200, { turnId: jobId, status: "RUNNING" }]);
});

test("find in chat returns the matching messages newest first, each with its turn", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "Find");
  assert.deepEqual((await call(user, "GET", `/bots/${bot.id}/transcript/matches?q=x`)).data, { total: 0, items: [] }, "no thread yet");
  const first = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "결제 서버 100%_경험을 강조해 줘" });
  const second = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "다른 이야기" });
  const [thread] = await threadsOf(bot.id);
  const assistantId = await uuid5Url(`push:chat:${jobIdOf(second)}:assistant`);
  await db.pg.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, text, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'ASSISTANT', '결제 서버 경험을 앞에 뒀어요', now() + interval '1 second')",
    [assistantId, user.id, thread.id]);

  const found = await call(user, "GET", `/bots/${bot.id}/transcript/matches?q=${encodeURIComponent("결제 서버")}`);

  assert.equal(found.status, 200);
  const items = viaJson<Array<{ messageId: string; turnId: string; at: string }>>(found.data.items);
  assert.deepEqual([found.data.total, items.map((item) => [item.messageId, item.turnId])], [2, [
    [assistantId, jobIdOf(second)],
    [await uuid5Url(`push:chat:${jobIdOf(first)}:user`), jobIdOf(first)],
  ]]);
  assert.ok(items.every((item) => !Number.isNaN(Date.parse(item.at))));
  const totalFor = async (q: string): Promise<Json> =>
    (await call(user, "GET", `/bots/${bot.id}/transcript/matches?q=${encodeURIComponent(q)}`)).data.total;
  assert.deepEqual([await totalFor("100%_경험"), await totalFor("결제%강조"), await totalFor("100_")], [1, 0, 0], "% and _ are text, not wildcards");
  assert.equal(await totalFor("서버 경험을 앞에"), 1);
  assert.equal((await call(user, "GET", `/bots/${bot.id}/transcript/matches`)).status, 400);
  assert.equal((await call(await db.person("PRO"), "GET", `/bots/${bot.id}/transcript/matches?q=x`)).status, 404, "another user's bot");
});

test("a queued status speaks the language of the app, not of the message", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const cases = [
    { text: "Hello there, please help me", accept: "ko", expected: "대기 중" },
    { text: "안녕하세요", accept: "en-US", expected: "Waiting" },
    { text: "할 일 추가해 줘. Reply in English.", accept: "ko", expected: "대기 중" },
  ];
  for (const item of cases) {
    const sent = await call(
      user, "POST", "/bots/push/messages/stream", { text: item.text },
      db.pg.query, crypto.randomUUID(), { "accept-language": item.accept });
    assert.equal(sent.status, 202);
    const status = await statusRows(jobIdOf(sent));
    assert.equal(status.length, 1);
    assert.equal(viaJson<JsonObject>(status[0].payload).text, item.expected);
  }
});

test("a tap and a turn the server starts carry the app's language, else the account's", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  await db.pg.query("UPDATE users SET locale = 'en-US' WHERE id = $1::uuid", [user.id]);
  const conversationId = crypto.randomUUID();
  await db.pg.query("INSERT INTO conversations (id, user_id, title) VALUES ($1::uuid, $2::uuid, 'lines')", [conversationId, user.id]);
  const queued = async (payload: Record<string, string>, headers: Record<string, string> = {}) => {
    const url = new URL("https://core.example/");
    const jobId = await enqueueResumeJob({
      request: new Request(url, { headers }), env: envFor(user), rid: "test", url, now: new Date(),
      user: {
        id: user.id, displayName: "", locale: "en-US", email: "", provider: "dev", plan: "PRO", subscriptionStatus: "NONE",
        stripeCustomerId: null, periodEndsAt: null, createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
      }, deps: { query: db!.pg.query, transaction: db!.pg.transaction },
    }, { conversationId, userId: user.id, payload });
    const [job] = await rows("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [jobId]);
    const status = await statusRows(jobId);
    await db!.pg.query("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1::uuid", [jobId]);
    return [viaJson<{ lang: string }>(job.payload).lang, viaJson<JsonObject>(status[0].payload).text];
  };
  // No send before: the account's locale.
  assert.deepEqual(await queued({ text: "확인해 줘", system_note: "true", origin: "routine" }), ["en", "Waiting"]);
  // The tap says which app it is, and the next turn of the server's own follows it.
  assert.deepEqual(await queued({ text: "" }, { "accept-language": "ko" }), ["ko", "대기 중"]);
  assert.deepEqual(await queued({ text: "확인해 줘", system_note: "true" }, { "accept-language": "en" }), ["ko", "대기 중"]);
  assert.deepEqual(await queued({ text: "" }), ["ko", "대기 중"]);
});

test("a retry says its lines in the language of the app that retries", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const bot = await companyBot(user, "Again");
  const turn = await sendTurn(user, bot.id);
  await db.pg.query("UPDATE ai_jobs SET status = 'FAILED' WHERE id = $1::uuid", [turn]);
  const retried = await call(user, "POST", `/bots/${bot.id}/turns/${turn}/retry`, undefined, db.pg.query, crypto.randomUUID(), { "accept-language": "en" });
  assert.equal(retried.status, 202);
  const [job] = await rows("SELECT payload FROM ai_jobs WHERE id = $1::uuid", [turn]);
  assert.equal(viaJson<{ lang: string }>(job.payload).lang, "en");
  const [last] = await rows("SELECT payload FROM chat_events WHERE job_id = $1::uuid AND type = 'status' ORDER BY id DESC LIMIT 1", [turn]);
  assert.equal(viaJson<JsonObject>(last.payload).text, "Waiting");
});

/** Leaves the user exactly `left` micro-credits; the month's plan credits are granted first. */
const leaveMicro = async (userId: string, left: number): Promise<void> => {
  await db!.pg.query(
    "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status) SELECT gen_random_uuid(), $1::uuid, 'OPENAI', 'm', true, 1, 1, balance_after - $2::bigint, 'SETTLED' FROM billing_ledger WHERE user_id = $1::uuid ORDER BY seq DESC LIMIT 1",
    [userId, left]);
};
const holds = (userId: string) => rows("SELECT status, amount_micro FROM credit_reservations WHERE user_id = $1::uuid ORDER BY created_at", [userId]);

test("a free user with less than the hold starts a turn on what is left", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("FREE");
  const bot = await companyBot(user, "LittleLeft");
  const first = await sendTurn(user, bot.id);
  await db.pg.query("UPDATE ai_jobs SET status = 'FAILED', updated_at = now() WHERE id = $1::uuid", [first]);
  await db.pg.query("UPDATE credit_reservations SET status = 'RELEASED' WHERE job_id = $1::uuid", [first]);
  await leaveMicro(user.id, 20_000);

  const retried = await retryTurn(user, bot.id, first);
  assert.equal(retried.status, 202);
  assert.deepEqual(await holds(user.id), [{ status: "RESERVED", amount_micro: "20000" }]);

  await db.pg.query("UPDATE ai_jobs SET status = 'DONE' WHERE id = $1::uuid", [first]);
  await db.pg.query("UPDATE credit_reservations SET status = 'SETTLED' WHERE job_id = $1::uuid", [first]);
  await sendTurn(user, bot.id);
  assert.deepEqual(await holds(user.id), [{ status: "SETTLED", amount_micro: "20000" }, { status: "RESERVED", amount_micro: "20000" }]);

  const second = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "질문" });
  assert.deepEqual([second.status, second.error?.code], [402, "INSUFFICIENT_CREDITS"]);
  assert.match(JSON.stringify(second.error), /"reason":"RUNNING_TURNS"/);
});

test("below the floor, and on a paid plan below its hold, the turn is refused", async (t) => {
  if (!db) {return t.skip(SKIP);}
  for (const [plan, left] of [["FREE", 9999], ["PRO", 20_000]] as const) {
    const user = await db.person(plan);
    const bot = await companyBot(user, `Refused${plan}`);
    const first = await sendTurn(user, bot.id);
    await db.pg.query("UPDATE credit_reservations SET status = 'SETTLED' WHERE job_id = $1::uuid", [first]);
    await leaveMicro(user.id, left);
    const refused = await call(user, "POST", `/bots/${bot.id}/messages/stream`, { text: "질문" });
    assert.deepEqual([refused.status, refused.error?.code], [402, "INSUFFICIENT_CREDITS"], plan);
    assert.match(JSON.stringify(refused.error), /"reason":"BALANCE"/);
  }
});

/** A Push Bot thread whose last send carried the app's AI choice, with an offered check waiting on it. */
const offeredCheck = async (user: Person): Promise<{ thread: string; card: string }> => {
  const sent = await call(user, "POST", "/bots/push/messages/stream", { text: "면접이 언제였지", ai: { provider: "OPENAI", model: "managed", effort: "LOW" } });
  assert.equal(sent.status, 202);
  const [conversation] = await rows("SELECT id FROM conversations WHERE user_id = $1::uuid", [user.id]);
  const card = crypto.randomUUID();
  await db!.pg.query(
    `INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, conversation_id, title, options, tool_args)
     VALUES ($1::uuid, $2::uuid, 'CHECK_OFFER', $1::uuid, 'h', 'PENDING', $3::uuid, '면접 일정', $4::jsonb, '{"gate": "offer_check"}')`,
    [card, user.id, conversation.id, JSON.stringify([{ id: "yes", label: "네, 확인해 주세요" }, { id: "later", label: "나중에요" }])]);
  return { thread: String(conversation.id), card };
};

const cardStatus = async (card: string) => (await rows("SELECT status FROM approvals WHERE id = $1::uuid", [card]))[0].status;
const resumeJobs = (user: Person) => rows("SELECT payload->'resume' AS resume, idempotency_key FROM ai_jobs WHERE user_id = $1::uuid AND payload ? 'resume'", [user.id]);

for (const [route, path] of [
  ["conversations", (thread: string, card: string) => `/conversations/${thread}/approvals/${card}`],
  ["bots", (_thread: string, card: string) => `/bots/push/approvals/${card}`],
] as const) {
  test(`yes on an offered check starts one job, and a second tap starts none (${route})`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await db.person("PRO");
    const { thread, card } = await offeredCheck(user);
    const key = crypto.randomUUID();
    const tap = (used: string) => call(user, "POST", path(thread, card), { optionId: "yes" }, undefined, used);

    const first = await tap(key);
    assert.deepEqual([first.status, first.data.status], [202, "APPROVED"]);
    const sameKey = await tap(key);
    const otherKey = await tap(crypto.randomUUID());

    assert.equal(sameKey.status, 202, "the stored answer");
    assert.deepEqual([otherKey.status, otherKey.error?.code], [409, "APPROVAL_ALREADY_RESOLVED"]);
    assert.deepEqual(await resumeJobs(user), [{ resume: { approvalId: card, optionId: "yes" }, idempotency_key: `approval:${card}` }]);
  });

  test(`later on an offered check starts no job (${route})`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await db.person("PRO");
    const { thread, card } = await offeredCheck(user);

    const answer = await call(user, "POST", path(thread, card), { optionId: "later" });

    assert.deepEqual([answer.status, await cardStatus(card), await resumeJobs(user)], [200, "APPROVED", []]);
  });
}

test("two taps of yes at once start one job", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const user = await db.person("PRO");
  const { card } = await offeredCheck(user);

  const answers = await Promise.all([1, 2].map(() => call(user, "POST", `/bots/push/approvals/${card}`, { optionId: "yes" })));

  assert.deepEqual(new Set(answers.map((answer) => answer.status)), new Set([202, 409]));
  assert.equal((await resumeJobs(user)).length, 1);
});

for (const [name, spoil, status, code] of [
  ["without consent", "UPDATE user_consents SET ai_transfer_at = NULL, ai_transfer_version = NULL WHERE user_id = $1::uuid", 403, "CONSENT_REQUIRED"],
  ["without credits", "UPDATE credit_reservations SET amount_micro = 1000000000000 WHERE user_id = $1::uuid", 402, "INSUFFICIENT_CREDITS"],
  ["over the monthly limit", "INSERT INTO ai_usage (id, user_id, provider, model, managed, input_tokens, output_tokens, cost_micro_credits, status) VALUES (gen_random_uuid(), $1::uuid, 'OPENROUTER', 'm', true, 1, 1, 1000000000000, 'SETTLED')", 403, "FEATURE_DISABLED"],
] as const) {
  test(`yes ${name} keeps the card and starts no job`, async (t) => {
    if (!db) {return t.skip(SKIP);}
    const user = await db.person("PRO");
    const { thread, card } = await offeredCheck(user);
    await db.pg.query(spoil, [user.id]);

    // The conversations route: the bot route asks for consent before it reaches the card.
    const answer = await call(user, "POST", `/conversations/${thread}/approvals/${card}`, { optionId: "yes" });

    assert.deepEqual([answer.status, answer.error?.code, await cardStatus(card), await resumeJobs(user)], [status, code, "PENDING", []]);
  });
}
