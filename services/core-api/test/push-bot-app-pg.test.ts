import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sendNotification } from "../src/push/notify.ts";
import { botsPg } from "../test-support/bots-pg.ts";
import type { BotsPg } from "../test-support/bots-pg.ts";
import { ctxFor, parseJson } from "../test-support/recorder.ts";

const URL_ = process.env.BILLING_PG_URL;
const SKIP = "set BILLING_PG_URL to a migrated Postgres";

let db: BotsPg | undefined;
before(async () => { if (URL_) {db = await botsPg(URL_);} });
after(async () => { await db?.close(); });

const PUSH_TOKEN = "ExponentPushToken[push-app]";
const BOT_TOKEN = "ExponentPushToken[bot-app]";

const setup = async () => {
  const user = await db!.person("FREE");
  const register = (token: string, app?: string) =>
    db!.call(user, "POST", "/me/devices", { token, platform: "ios", app });
  assert.equal((await register(PUSH_TOKEN)).status, 201);
  assert.equal((await register(BOT_TOKEN, "push-bot")).status, 201);
  return { user, register };
};

const sendAs = async (userId: string, type: string, title: string) => {
  const sent: Array<string> = [];
  const ctx = ctxFor({
    query: db!.pg.query,
    fetch: async (_input, init) => { sent.push(String(init?.body ?? "")); return new Response("{}"); },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret" });
  const id = await sendNotification(ctx, { userId, type, title, body: "", target: { kind: "bot", id: "b" } });
  const recipients = sent.flatMap((body) => parseJson<Array<{ to: string }>>(body).map((m) => m.to)).sort();
  return { id, recipients };
};

test("a device registers without app as push, and re-registering moves it to the given app", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user, register } = await setup();
  const apps = async () => (await db!.pg.query("SELECT token, app FROM user_devices WHERE user_id = $1::uuid ORDER BY token", [user.id])).rows
    .map((r) => `${r.token}:${r.app}`);
  assert.deepEqual(await apps(), [`${BOT_TOKEN}:push-bot`, `${PUSH_TOKEN}:push`]);
  assert.equal((await register(PUSH_TOKEN, "push-bot")).data.app, "push-bot");
  assert.equal((await apps()).includes(`${PUSH_TOKEN}:push-bot`), true);
  assert.equal((await register("t", "ipad")).status, 422);
});

test("a Bot notification reaches both apps and a Push notification only the Push app", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user } = await setup();
  const bot = await sendAs(user.id, "AI_DONE", "bot");
  assert.deepEqual(bot.recipients, [BOT_TOKEN, PUSH_TOKEN]);
  const push = await sendAs(user.id, "OFFER", "push");
  assert.deepEqual(push.recipients, [PUSH_TOKEN]);
  const sources = (await db.pg.query("SELECT title, source FROM notifications WHERE user_id = $1::uuid ORDER BY title", [user.id])).rows
    .map((r) => `${r.title}:${r.source}`);
  assert.deepEqual(sources, ["bot:bot", "push:push"]);
});

test("notification list and unread count filter by source", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user } = await setup();
  await sendAs(user.id, "AI_DONE", "bot");
  await sendAs(user.id, "OFFER", "push");
  const titles = async (query: string) => {
    const { data } = (await db!.call(user, "GET", `/me/notifications${query}`)).body;
    return parseJson<Array<{ title: string }>>(JSON.stringify(data)).map((n) => n.title);
  };
  assert.deepEqual(await titles("?source=bot"), ["bot"]);
  assert.deepEqual(await titles("?source=push"), ["push"]);
  assert.equal((await titles("")).length, 2);
  assert.equal((await db.call(user, "GET", "/me/notifications/unread?source=bot")).data.count, 1);
  assert.equal((await db.call(user, "GET", "/me/notifications/unread")).data.count, 2);
});
