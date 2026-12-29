import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CoreEnv, Deps } from "../src/handler.ts";
import type { QueryResult } from "../src/db.ts";
import type { JsonObject } from "../src/json.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { withSubject } from "../src/routes/notification-jobs.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ACTION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NOW = "2026-12-16T00:00:00.000Z";
const SECRET = "internal-secret";
const ENV: CoreEnv = { APP_ENV: "production", INTERNAL_API_SECRET: SECRET, EXPO_ACCESS_TOKEN: "expo-secret" };
const SIGNED = { "x-push-internal-secret": SECRET, "x-push-act-as": USER };

type Call = { sql: string; params: Array<unknown> };
type World = { session?: { title: string; allowed: boolean } | null; locale?: string };

const rows = (list: QueryResult["rows"]): QueryResult => ({ rows: list, rowCount: list.length });

const send = async (body: Record<string, string>, world: World = {}, headers: Record<string, string> = SIGNED) => {
  resetLimits();
  const seen: Array<Call> = [];
  const pushed: Array<Array<{ title: string; body: string; data: JsonObject }>> = [];
  const claimed = new Set<string>();
  const session = world.session === undefined ? { title: "로그인 고치기", allowed: true } : world.session;
  const query: Deps["query"] = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("FROM users") && sql.includes("display_name")) {
      return rows([{ id: USER, display_name: "Ada", locale: "ko", plan: "ULTRA", created_at: NOW, is_employer: false }]);
    }
    if (sql.includes("FROM code.code_sessions")) {return rows(session ? [session] : []);}
    if (sql.includes("INSERT INTO notification_dedupes")) {
      const key = String(params[0]);
      if (claimed.has(key)) {return rows([]);}
      claimed.add(key);
      return rows([{ dedupe_key: key }]);
    }
    if (sql.includes("user_devices")) {return rows([{ token: "ExponentPushToken[abc]", app: "push-bot" }]);}
    if (world.locale && sql.includes("SELECT locale FROM users")) {return rows([{ locale: world.locale }]);}
    return rows([]);
  };
  const fetchImpl: typeof fetch = async (_input, init) => {
    pushed.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  };
  const post = () => handle(new Request("https://core.internal/api/v1/internal/notifications/code", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ userId: USER, sessionId: SESSION, runId: RUN, ...body }),
  }), ENV, { query, now: () => new Date(NOW), fetch: fetchImpl });
  const first = await post();
  const second = await post();
  return { first, second, seen, pushed, id: async () => idOf(first), idOfSecond: () => idOf(second) };
};

const idOf = async (res: Response): Promise<string | null> => {
  const id = (await res.clone().json()).data?.id;
  return typeof id === "string" ? id : null;
};

const message = (run: Awaited<ReturnType<typeof send>>) => run.pushed[0][0];

test("done: copy, push-bot tap target and the exact push data", async () => {
  const run = await send({ outcome: "done" });
  assert.equal(run.first.status, 201);
  assert.equal(message(run).title, "코드 작업이 끝났어요");
  assert.equal(message(run).body, "로그인 고치기 · 바뀐 내용을 확인하고 올려 주세요");
  assert.deepEqual(message(run).data, {
    kind: "code_session", id: SESSION, url: `/code/${SESSION}`, code: { outcome: "done" }, navigate: `/code/${SESSION}`,
  });
  const insert = run.seen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.equal(insert?.params[2], "AI_DONE");
  assert.equal(insert?.params[8], "bot");
});

test("failed and stopped share the stopped copy", async () => {
  for (const outcome of ["failed", "stopped"]) {
    const run = await send({ outcome });
    assert.equal(message(run).title, "코드 작업이 멈췄어요");
    assert.equal(message(run).body, "로그인 고치기 · 무엇이 멈췄는지 확인해 주세요");
    assert.deepEqual(message(run).data.code, { outcome });
  }
});

test("action: each type has its own word and particle, and the data carries the action", async () => {
  const words = { merge: "머지를", issue: "이슈 만들기를", comment: "댓글을" };
  for (const [actionType, word] of Object.entries(words)) {
    const run = await send({ outcome: "action", actionId: ACTION, actionType });
    assert.equal(message(run).title, "승인할 작업이 있어요");
    assert.equal(message(run).body, `로그인 고치기 · ${word} 확인해 주세요`);
    assert.deepEqual(message(run).data.code, { outcome: "action", actionId: ACTION, actionType });
  }
});

test("an empty title falls back to 코드 작업", async () => {
  const run = await send({ outcome: "done" }, { session: { title: "  ", allowed: true } });
  assert.equal(message(run).body, "코드 작업 · 바뀐 내용을 확인하고 올려 주세요");
});

test("the same run or action is pushed once", async () => {
  const run = await send({ outcome: "done" });
  assert.equal(typeof await run.id(), "string");
  assert.equal(await run.idOfSecond(), null);
  assert.equal(run.pushed.length, 1);
  const key = run.seen.find((call) => call.sql.includes("INSERT INTO notification_dedupes"))?.params[0];
  assert.equal(key, `code-done:${RUN}`);
  const action = await send({ outcome: "action", actionId: ACTION, actionType: "merge" });
  assert.equal(action.seen.find((call) => call.sql.includes("INSERT INTO notification_dedupes"))?.params[0], `code-action:${ACTION}`);
});

test("only push-bot devices are asked for", async () => {
  const run = await send({ outcome: "done" });
  const devices = run.seen.find((call) => call.sql.includes("user_devices"));
  assert.ok(devices?.sql.includes("d.app = $3"));
  assert.equal(devices?.params[2], "push-bot");
});

test("notify_ai_done off or an unknown session sends nothing", async () => {
  for (const session of [{ title: "x", allowed: false }, null]) {
    const run = await send({ outcome: "done" }, { session });
    assert.equal(run.first.status, 201);
    assert.equal(await run.id(), null);
    assert.equal(run.pushed.length, 0);
    assert.equal(run.seen.some((call) => call.sql.includes("INSERT INTO notifications")), false);
  }
});

test("bad bodies are refused", async () => {
  const bad: Array<Record<string, string>> = [{ outcome: "nope" }, { outcome: "done", sessionId: "x" }, { outcome: "done", runId: "x" }, { outcome: "done", userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    { outcome: "action", actionId: ACTION, actionType: "delete" }, { outcome: "action", actionType: "merge" }];
  for (const body of bad) {
    const run = await send(body);
    assert.ok(run.first.status === 400 || run.first.status === 403 || run.first.status === 422, JSON.stringify(body));
    assert.equal(run.pushed.length, 0);
  }
});

test("auth is required", async () => {
  const wrong: Array<Record<string, string>> = [{}, { "x-push-internal-secret": "wrong", "x-push-act-as": USER }, { authorization: "Bearer job-secret" }];
  for (const headers of wrong) {
    const run = await send({ outcome: "done" }, {}, headers);
    assert.ok(run.first.status === 401 || run.first.status === 403, String(run.first.status));
    assert.equal(run.pushed.length, 0);
  }
});

test("an English account hears that code is done in English", async () => {
  const run = await send({ outcome: "done" }, { locale: "en" });
  assert.equal(message(run).title, "Code is done");
  assert.equal(message(run).body, "로그인 고치기 · Review the changes and publish them");
});

test("withSubject picks 이 or 가 by the last syllable", () => {
  assert.deepEqual(["Push Bot", "토스 Bot", "리서치봇", "하루", "모아페이", "bot"].map(withSubject),
    ["Push Bot이", "토스 Bot이", "리서치봇이", "하루가", "모아페이가", "bot이"]);
});
