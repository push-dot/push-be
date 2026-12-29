import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { appForTarget, deliverPush, navigateOf } from "../src/push/notifier.ts";
import { sendNotification } from "../src/push/notify.ts";
import { watchNotices } from "../src/routes/notification-watches.ts";
import { ctxFor, parseJson } from "../test-support/recorder.ts";

type Message = { to: string; data: { kind: string; id: string; navigate?: string } };

const send = async (target: Record<string, string>) => {
  const sent: Array<Message> = [];
  const ctx = ctxFor({
    query: async () => ({ rows: [{ token: "push-app", app: "push" }, { token: "bot-app", app: "push-bot" }], rowCount: 2 }),
    fetch: async (_input, init) => { sent.push(...parseJson<Array<Message>>(String(init?.body ?? ""))); return new Response("{}"); },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret" });
  await deliverPush(ctx, "u", "title", "body", target, "bot");
  return Object.fromEntries(sent.map((m) => [m.to, m.data]));
};

test("a push-bot device gets the app screen as data.navigate; the Push app's data stays the target", async () => {
  const data = await send({ kind: "bot", id: "b1" });
  assert.deepEqual(data["push-app"], { kind: "bot", id: "b1" });
  assert.deepEqual(data["bot-app"], { kind: "bot", id: "b1", navigate: "/bots/b1" });
});

test("each app gets its own request, one refusal does not stop the other, an unknown app is skipped without its token", async (t) => {
  const requests: Array<Array<string>> = [];
  const logged: Array<string> = [];
  t.mock.method(console, "warn", (line: string) => { logged.push(line); });
  await deliverPush(ctxFor({
    query: async () => ({ rows: [{ token: "push-app", app: "push" }, { token: "bot-app", app: "push-bot" }, { token: "odd-token", app: "other" }], rowCount: 3 }),
    fetch: async (_input, init) => {
      const tokens = parseJson<Array<Message>>(String(init?.body ?? "")).map((message) => message.to);
      requests.push(tokens);
      return new Response("{}", { status: tokens.includes("push-app") ? 400 : 200 });
    },
  }, { APP_ENV: "production" }), "u", "title", "body", { kind: "bot", id: "b1" }, "bot");
  assert.deepEqual(requests, [["push-app"], ["bot-app"]]);
  assert.deepEqual(logged, ["expo push: 1 devices skipped, their app is unknown", JSON.stringify({ event: "push.refused", level: "warning", code: "http_400", app: "push" })]);
});

const logsFor = async (t: TestContext, response: Response) => {
  const logged: Array<string> = [];
  t.mock.method(console, "warn", (line: string) => { logged.push(line); });
  await deliverPush(ctxFor({
    query: async () => ({ rows: [{ token: "secret-token", app: "push-bot" }], rowCount: 1 }),
    fetch: async () => response,
  }, { APP_ENV: "production" }), "u", "title", "body", { kind: "bot", id: "b1" }, "bot");
  return logged;
};

test("a refused ticket inside a 200 answer logs its code and app only", async (t) => {
  const ticket = { status: "error", message: "secret-token is not registered", details: { error: "DeviceNotRegistered" } };
  assert.deepEqual(await logsFor(t, new Response(JSON.stringify({ data: [ticket] }))),
    [JSON.stringify({ event: "push.refused", level: "warning", code: "DeviceNotRegistered", app: "push-bot" })]);
});

test("an answer that cannot be read is logged once and does not throw", async (t) => {
  assert.deepEqual(await logsFor(t, new Response("<html>")),
    [JSON.stringify({ event: "push.refused", level: "warning", code: "unreadable_answer", app: "push-bot" })]);
});

test("navigate opens the app screen for code sessions and bots, and keeps other targets", () => {
  assert.equal(navigateOf({ kind: "code_session", id: "c1" }), "/code/c1");
  assert.equal(navigateOf({ kind: "bot", id: "b1" }), "/bots/b1");
  assert.equal(navigateOf({ kind: "posting", id: "p1" }), "/notification/posting/p1");
});

test("navigate escapes the target and needs a kind", () => {
  assert.equal(navigateOf({ kind: "code_session", id: "a/b c" }), "/code/a%2Fb%20c");
  assert.equal(navigateOf({ kind: "posting", id: "a/b c" }), "/notification/posting/a%2Fb%20c");
  assert.equal(navigateOf({ kind: "conversation" }), "/notification/conversation/");
  assert.equal(navigateOf({ kind: "code_session" }), "/notification/code_session/");
  assert.equal(navigateOf({ id: "x" }), null);
});

test("appForTarget routes Bot and Code to push-bot, conversation to the Push app only", () => {
  assert.equal(appForTarget({ kind: "bot", id: "b1" }), "push-bot");
  assert.equal(appForTarget({ kind: "code_session", id: "c1" }), "push-bot");
  assert.equal(appForTarget({ kind: "conversation", id: "v1" }), "push");
  assert.equal(appForTarget({ kind: "posting", id: "p1" }), null);
});

type Call = { sql: string; params: Array<unknown> };

const sendCtx = (seen: Array<Call>, queueBackend: string) => ctxFor({
  query: async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.includes("INSERT INTO ai_jobs")) {return { rows: [{ id: "job", queue: "q:notify" }], rowCount: 1 };}
    if (sql.includes("FROM user_devices")) {return { rows: [{ token: "bot-app", app: "push-bot" }], rowCount: 1 };}
    return { rows: [], rowCount: 0 };
  },
  fetch: async () => new Response("{}"),
}, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret", QUEUE_BACKEND: queueBackend });

test("sendNotification enqueues app push-bot for a Bot target and push for a conversation", async () => {
  const seen: Array<Call> = [];
  const ctx = sendCtx(seen, "redis");
  await sendNotification(ctx, { userId: "u", type: "AI_DONE", title: "t", body: "b", target: { kind: "bot", id: "b1" } });
  await sendNotification(ctx, { userId: "u", type: "AI_DONE", title: "t", body: "b", target: { kind: "conversation", id: "c1" } });
  const payloads = seen.flatMap((call) => call.sql.includes("INSERT INTO ai_jobs")
    ? [parseJson<{ app?: string }>(String(call.params[7]))]
    : []);
  assert.equal(payloads[0].app, "push-bot");
  assert.equal(payloads[1].app, "push");
});

test("direct sendNotification passes app push-bot to deliverPush for a Bot target and push for a conversation", async () => {
  const seen: Array<Call> = [];
  const ctx = sendCtx(seen, "postgres");
  await sendNotification(ctx, { userId: "u", type: "AI_DONE", title: "t", body: "b", target: { kind: "bot", id: "b1" } });
  assert.equal(seen.find((call) => call.sql.includes("FROM user_devices"))?.params[2], "push-bot");
  seen.length = 0;
  await sendNotification(ctx, { userId: "u", type: "AI_DONE", title: "t", body: "b", target: { kind: "conversation", id: "c1" } });
  assert.equal(seen.find((call) => call.sql.includes("FROM user_devices"))?.params[2], "push");
});

test("the same notice is the receiver's language, and a plain string does not read locale", async () => {
  const seen: Array<Call> = [];
  const pushes: Array<string> = [];
  const ctx = ctxFor({
    query: async (sql, params = []) => {
      seen.push({ sql, params });
      if (sql.includes("SELECT locale FROM users")) {
        const id = String(params[0]);
        const locale = id === "en-user" ? "en" : id === "ko-user" ? "ko" : undefined;
        return { rows: locale ? [{ locale }] : [], rowCount: locale ? 1 : 0 };
      }
      if (sql.includes("INSERT INTO notifications")) {return { rows: [], rowCount: 1 };}
      if (sql.includes("FROM user_devices")) {return { rows: [{ token: "ExponentPushToken[x]", app: "push" }], rowCount: 1 };}
      return { rows: [], rowCount: 0 };
    },
    fetch: async (_input, init) => {
      pushes.push(String(init?.body ?? ""));
      return new Response("{}");
    },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret", QUEUE_BACKEND: "postgres" });
  const notice = {
    userId: "en-user", type: "COMMENT",
    title: { ko: "새 댓글", en: "New comment" },
    body: { ko: "안녕", en: "Hi" },
    pushBody: { ko: "안녕", en: "Hi" },
    target: { kind: "post", id: "p1" },
  };
  await sendNotification(ctx, notice);
  await sendNotification(ctx, { ...notice, userId: "ko-user" });
  const notes = seen.filter((call) => call.sql.includes("INSERT INTO notifications"));
  assert.equal(notes[0]?.params[3], "New comment");
  assert.equal(notes[0]?.params[4], "Hi");
  assert.equal(notes[1]?.params[3], "새 댓글");
  assert.equal(notes[1]?.params[4], "안녕");
  assert.equal(JSON.parse(pushes[0])[0].title, "New comment");
  assert.equal(JSON.parse(pushes[0])[0].body, "Hi");
  assert.equal(JSON.parse(pushes[1])[0].title, "새 댓글");
  assert.equal(JSON.parse(pushes[1])[0].body, "안녕");
  const before = seen.filter((call) => call.sql.includes("SELECT locale FROM users")).length;
  await sendNotification(ctx, { userId: "en-user", type: "COMMENT", title: "t", body: "b", target: { kind: "post", id: "p1" } });
  assert.equal(seen.filter((call) => call.sql.includes("SELECT locale FROM users")).length, before);
});

test("a closed posting tells an English watcher in English", async () => {
  const seen: Array<Call> = [];
  const pushes: Array<string> = [];
  const ctx = ctxFor({
    query: async (sql, params = []) => {
      seen.push({ sql, params });
      if (sql.includes("SELECT locale FROM users")) {return { rows: [{ locale: "en" }], rowCount: 1 };}
      if (sql.includes("INSERT INTO notifications")) {return { rows: [], rowCount: 1 };}
      if (sql.includes("FROM user_devices")) {return { rows: [{ token: "ExponentPushToken[x]", app: "push" }], rowCount: 1 };}
      return { rows: [], rowCount: 0 };
    },
    fetch: async (_input, init) => {
      pushes.push(String(init?.body ?? ""));
      return new Response("{}");
    },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret", QUEUE_BACKEND: "postgres" });
  const notice = watchNotices([{ user_id: "en-user", bot_id: "b-1", display_name: "모아페이", id: "p-closed", title: "백엔드 개발자", change: "closed", n: 1 }])[0];
  await sendNotification(ctx, notice);
  const row = seen.find((call) => call.sql.includes("INSERT INTO notifications"));
  assert.equal(row?.params[3], "Job posting closed");
  assert.equal(row?.params[4], "백엔드 개발자");
  assert.equal(JSON.parse(pushes[0])[0].body, "백엔드 개발자 is closed");
});
