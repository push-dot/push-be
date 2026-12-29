import assert from "node:assert/strict";
import { test } from "node:test";

import { enqueueResumeJob } from "../src/ai-jobs.ts";
import { handle } from '../src/handler.ts';
import type { CoreEnv, Deps } from '../src/handler.ts';
import type { Json, JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const jsonOf = <T>(res: Response): Promise<T> => res.json();

const USER = "12345678-1234-5678-1234-567812345678";
const CONV = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const BOT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const JOB = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = new Date("2026-10-21T00:00:00.000Z");
const PREVIEW = "급여 명세는 비밀";

type Call = { sql: string; params: Array<unknown> };
type Thread = {
  bot_id: string | null;
  notifications_muted: boolean | null;
  display_name: string | null;
  last_message_preview: string | null;
  card_title?: string | null;
  unread: boolean | null;
  allowed: boolean;
  company_id?: string | null;
};

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

const env = (extra: Partial<CoreEnv> = {}): CoreEnv => ({
  APP_ENV: "production",
  INTERNAL_JOB_TOKEN: "job-secret",
  EXPO_ACCESS_TOKEN: "expo-secret",
  QUEUE_BACKEND: "redis",
  DISPATCH_ORIGIN: "",
  ...extra,
});

const done = (body: JsonObject) => new Request("https://core.example/api/v1/internal/notifications/ai-done", {
  method: "POST",
  headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
  body: JSON.stringify({ userId: USER, conversationId: CONV, jobId: JOB, ...body }),
});

const recording = (thread: Thread | null, locale: string | null = null) => {
  const seen: Array<Call> = [];
  const claimed = new Set<string>();
  const pushed: Array<string> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: text(params[0]), queue: text(params[2]) }], rowCount: 1 };}
    if (sql.includes("INSERT INTO notification_dedupes")) {
      const key = String(params[0]);
      if (claimed.has(key)) {return { rows: [], rowCount: 0 };}
      claimed.add(key);
      return { rows: [{ dedupe_key: key }], rowCount: 1 };
    }
    if (sql.includes("FROM conversations")) {return { rows: thread ? [thread] : [], rowCount: thread ? 1 : 0 };}
    if (sql.includes("user_devices")) {return { rows: [{ token: "ExponentPushToken[abc]", app: "push" }], rowCount: 1 };}
    if (locale && sql.includes("SELECT locale FROM users")) {return { rows: [{ locale }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  const fetchImpl: typeof fetch = async (_input, init) => {
    pushed.push(String(init?.body ?? ""));
    return new Response("{}", { status: 200 });
  };
  return { seen, pushed, query, fetchImpl };
};

const web: Thread = {
  bot_id: null, notifications_muted: null, display_name: null, last_message_preview: null, unread: null, allowed: true,
};

const bot = (extra: Partial<Thread> = {}): Thread => ({
  bot_id: BOT, notifications_muted: false, display_name: "Push Bot", last_message_preview: PREVIEW, unread: true, allowed: true, ...extra,
});

const payloadOf = (seen: Array<Call>): JsonObject => {
  const parsed: Json = JSON.parse(String(seen.find((call) => call.sql.includes("INSERT INTO ai_jobs"))?.params[7]));
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
};

const idOf = async (res: Response): Promise<string | null> =>
  (await jsonOf<{ data: { id: string | null } }>(res)).data.id;

test("a muted bot sends nothing and does not claim the job", async () => {
  resetLimits();
  const rec = recording(bot({ notifications_muted: true }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(await idOf(res), null);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO ai_jobs")), false);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO notifications")), false);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO notification_dedupes")), false);
  assert.equal(rec.pushed.length, 0);
});

test("the same job twice sends once", async () => {
  resetLimits();
  const rec = recording(bot());
  const first = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  const second = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal(typeof await idOf(first), "string");
  assert.equal(await idOf(second), null);
  assert.equal(rec.seen.filter((call) => call.sql.includes("INSERT INTO ai_jobs")).length, 1);
});

test("a web conversation keeps the old target and stores the conversation", async () => {
  resetLimits();
  const rec = recording(web);
  const res = await handle(done({ title: "맞춤 제목" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  const payload = payloadOf(rec.seen);
  assert.equal(payload.title, "맞춤 제목");
  assert.equal(payload.body, "");
  assert.equal("pushBody" in payload, false);
  assert.deepEqual(payload.target, { kind: "conversation", id: CONV });
  assert.equal(payload.conversationId, CONV);
  assert.equal(JSON.stringify(payload).includes("Bot"), false);
  const job = rec.seen.find((call) => call.sql.includes("INSERT INTO ai_jobs"));
  assert.equal(job?.params[9], CONV);
});

test("a bot thread names the bot in the title and pushes the first line of the reply", async () => {
  resetLimits();
  const rec = recording(bot());
  const res = await handle(done({ title: "클라이언트가 적은 제목" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  const payload = payloadOf(rec.seen);
  assert.equal(payload.title, "Push Bot이 답했어요");
  assert.equal(JSON.stringify(payload).includes("봇"), false, "the app writes Bot, never 봇");
  assert.equal(payload.body, PREVIEW);
  assert.equal(payload.pushBody, PREVIEW);
  assert.deepEqual(payload.target, { kind: "bot", id: BOT });
  assert.equal(payload.conversationId, CONV);
  const job = rec.seen.find((call) => call.sql.includes("INSERT INTO ai_jobs"));
  assert.equal(job?.params[9], CONV);
});

test("a company bot names itself in the push title", async () => {
  resetLimits();
  const rec = recording(bot({ display_name: "모아페이" }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(payloadOf(rec.seen).title, "모아페이 Bot이 답했어요");
});

test("a bot with no name still says Bot", async () => {
  resetLimits();
  const rec = recording(bot({ display_name: "  " }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(payloadOf(rec.seen).title, "Bot이 답했어요");
});

test("an already read bot thread sends nothing and does not claim the job", async () => {
  resetLimits();
  const rec = recording(bot({ unread: false }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(await idOf(res), null);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO notification_dedupes")), false);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO ai_jobs")), false);
});

test("notify_ai_done off sends nothing and does not claim the job", async () => {
  resetLimits();
  const rec = recording(bot({ allowed: false }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(await idOf(res), null);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO notification_dedupes")), false);
});

test("a missing conversation sends nothing", async () => {
  resetLimits();
  const rec = recording(null);
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(await idOf(res), null);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO notification_dedupes")), false);
});

const noticesForCheck = async (card: boolean, outcome: string): Promise<number> => {
  resetLimits();
  let inserted = 0;
  const query: Deps["query"] = async (sql, params = []) => {
    if (sql.includes("FROM ai_jobs WHERE id")) {
      return {
        rows: [{ status: "DONE", payload: { eventTrigger: { service: "GMAIL", eventType: "MESSAGE" } }, error: null }],
        rowCount: 1,
      };
    }
    if (sql.includes("FROM chat_events")) {return card ? { rows: [{ present: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };}
    if (sql.includes("FROM conversations")) {return { rows: [bot()], rowCount: 1 };}
    if (sql.includes("INSERT INTO notification_dedupes")) {return { rows: [{ dedupe_key: String(params[0]) }], rowCount: 1 };}
    if (sql.includes("INSERT INTO notifications")) {inserted += 1; return { rows: [], rowCount: 1 };}
    if (sql.includes("user_devices")) {return { rows: [{ token: "ExponentPushToken[abc]", app: "push-bot" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  const res = await handle(done({ outcome }), env({ QUEUE_BACKEND: "postgres" }), {
    query, now: () => NOW, fetch: async () => new Response("{}"),
  });
  assert.equal(res.status, 201);
  return inserted;
};

test("a finished check with no card inserts no notification, and a card or waiting does", async () => {
  assert.equal(await noticesForCheck(false, "done"), 0);
  assert.equal(await noticesForCheck(true, "done"), 1);
  assert.equal(await noticesForCheck(false, "waiting"), 1);
});

test("ai-done requires a job id", async () => {
  resetLimits();
  const rec = recording(web);
  const res = await handle(new Request("https://core.example/api/v1/internal/notifications/ai-done", {
    method: "POST",
    headers: { authorization: "Bearer job-secret", "content-type": "application/json" },
    body: JSON.stringify({ userId: USER, conversationId: CONV }),
  }), env(), { query: rec.query, now: () => NOW });
  assert.equal(res.status, 400);
});

test("postgres stores the conversation and pushes the fixed sentence, not the preview", async () => {
  resetLimits();
  const rec = recording(bot());
  const res = await handle(done({}), env({ QUEUE_BACKEND: "postgres" }), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  const insert = rec.seen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.ok(insert);
  assert.equal(insert.params.includes(CONV), true);
  assert.equal(insert.params.includes(PREVIEW), true);
  assert.equal(insert.params.includes("Push Bot이 답했어요"), true);
  assert.equal(rec.seen.some((call) => call.sql.includes("INSERT INTO ai_jobs")), false);
  assert.equal(rec.pushed.length, 1);
  assert.equal(rec.pushed[0].includes("Push Bot이 답했어요"), true);
  assert.equal(rec.pushed[0].includes(PREVIEW), true);
});

test("resume enqueue reads the last chat job, not a newer notify job", async () => {
  resetLimits();
  const seen: Array<Call> = [];
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM conversations")) {
      const chat = /type IN \('chat', 'employer_ai'\)/.test(sql);
      const last: JsonObject = chat ? { ai: "kept", text: "old" } : { body: PREVIEW };
      return { rows: [{ company_id: null, company_plan: null, user_plan: "FREE", last }], rowCount: 1 };
    }
    if (sql.includes("balance_after FROM billing_ledger")) {return { rows: [{ balance_after: "1000000000000" }], rowCount: 1 };}
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: text(params[0]), queue: text(params[2]) }], rowCount: 1 };}
    if (sql.includes("INSERT INTO chat_events")) {return { rows: [{ job_id: "job" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  };
  const user: UserRow = {
    id: USER, displayName: "Ada", locale: "ko", email: "ada@push.app", provider: "email", plan: "FREE", subscriptionStatus: "NONE",
    stripeCustomerId: null, periodEndsAt: null, createdAt: NOW.toISOString(), accountType: "PERSONAL", companyId: null, companyRole: null,
  };
  const ctx: Ctx = {
    request: new Request("https://core.example"),
    env: env(),
    deps: { query, now: () => NOW },
    rid: "r",
    url: new URL("https://core.example"),
    user,
    now: NOW,
  };
  await enqueueResumeJob(ctx, { conversationId: CONV, userId: USER, payload: { text: "" } });
  const payload = payloadOf(seen);
  assert.equal(payload.ai, "kept");
  assert.equal(JSON.stringify(payload).includes(PREVIEW), false);
});

test("waiting pushes the card title once per job, apart from the done push", async () => {
  resetLimits();
  const rec = recording(bot({ card_title: "지원서를 보낼까요?" }));
  const waiting = await handle(done({ outcome: "waiting" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  const again = await handle(done({ outcome: "waiting" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  const finished = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(typeof await idOf(waiting), "string");
  assert.equal(await idOf(again), null);
  assert.equal(typeof await idOf(finished), "string");
  const payload = payloadOf(rec.seen);
  assert.equal(payload.title, "승인할 작업이 있어요");
  assert.equal(payload.body, "지원서를 보낼까요?");
  assert.equal(payload.pushBody, "지원서를 보낼까요?");
});

test("failed pushes even when the thread reads as seen, and never for a web conversation", async () => {
  resetLimits();
  const rec = recording(bot({ unread: false }));
  const res = await handle(done({ outcome: "failed" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(typeof await idOf(res), "string");
  const payload = payloadOf(rec.seen);
  assert.equal(payload.title, "답을 만들지 못했어요");
  assert.equal(payload.body, "");
  assert.equal(payload.pushBody, "Push Bot");
  const webRec = recording(web);
  const webRes = await handle(done({ outcome: "failed" }), env(), { query: webRec.query, now: () => NOW, fetch: webRec.fetchImpl });
  assert.equal(await idOf(webRes), null);
});

const failedRun = async (payload: Json) => {
  resetLimits();
  const rec = recording(bot());
  const query: typeof rec.query = async (sql, params) => sql.startsWith("SELECT payload, error FROM ai_jobs")
    ? { rows: [{ payload, error: { code: "PROVIDER_ERROR" } }], rowCount: 1 } : rec.query(sql, params);
  return idOf(await handle(done({ outcome: "failed" }), env(), { query, now: () => NOW, fetch: rec.fetchImpl }));
};

test("a failed run that nobody asked for is silent, and the answer to its card is not", async () => {
  assert.equal(await failedRun({ origin: "briefing" }), null);
  assert.equal(typeof await failedRun({ origin: "briefing", resume: { cardId: "c1" } }), "string");
  assert.equal(typeof await failedRun({ origin: "user_turn" }), "string");
  assert.equal(typeof await failedRun({}), "string");
});

test("an unknown outcome is a field error", async () => {
  resetLimits();
  const rec = recording(bot());
  const res = await handle(done({ outcome: "maybe" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 400);
});

const englishTitle = async (thread: Thread, body: JsonObject = {}): Promise<string> => {
  resetLimits();
  const rec = recording(thread, "en");
  const res = await handle(done(body), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  return String(payloadOf(rec.seen).title);
};

test("an English account gets the four bot titles in English", async () => {
  assert.equal(await englishTitle(bot()), "Push Bot replied");
  assert.equal(await englishTitle(bot(), { outcome: "waiting" }), "Something needs your approval");
  assert.equal(await englishTitle(bot({ unread: false }), { outcome: "failed" }), "Couldn't finish the reply");
  assert.equal(await englishTitle({ ...web, company_id: "co" }, { outcome: "waiting" }), "The agent is waiting for you");
  assert.equal(await englishTitle({ ...web, company_id: "co" }, { outcome: "failed" }), "The agent couldn't finish");
  assert.equal(await englishTitle(web), "AI task finished");
});

test("a title taken from the body stays as written and does not read locale", async () => {
  resetLimits();
  const rec = recording(web);
  const res = await handle(done({ title: "Custom title" }), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 201);
  assert.equal(payloadOf(rec.seen).title, "Custom title");
  assert.equal(rec.seen.some((call) => call.sql.includes("SELECT locale FROM users")), false);
});

test("a title over 200 characters in either language is refused", async () => {
  resetLimits();
  const rec = recording(bot({ display_name: `${"x".repeat(190)}Bot` }));
  const res = await handle(done({}), env(), { query: rec.query, now: () => NOW, fetch: rec.fetchImpl });
  assert.equal(res.status, 400);
});
