import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { handle } from "../src/handler.ts";
import { sha256Hex } from "../src/http.ts";
import { markForDeletion } from "../src/routes/auth.ts";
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

const sendAs = async (userId: string, type: string, title: string, target: Record<string, string>) => {
  const sent: Array<string> = [];
  const ctx = ctxFor({
    query: db!.pg.query,
    fetch: async (_input, init) => { sent.push(String(init?.body ?? "")); return new Response("{}"); },
  }, { APP_ENV: "production", EXPO_ACCESS_TOKEN: "expo-secret" });
  const id = await sendNotification(ctx, { userId, type, title, body: "", target });
  const messages = sent.flatMap((body) => parseJson<Array<{ to: string; data: { navigate?: string } }>>(body));
  const recipients = messages.map((m) => m.to).sort();
  const navigate = Object.fromEntries(messages.map((m) => [m.to, m.data.navigate ?? null]));
  return { id, recipients, navigate };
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

test("a Bot notification reaches only push-bot and a Push notification only the Push app", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user } = await setup();
  const bot = await sendAs(user.id, "AI_DONE", "bot", { kind: "bot", id: "b" });
  assert.deepEqual(bot.recipients, [BOT_TOKEN]);
  assert.deepEqual(bot.navigate, { [BOT_TOKEN]: "/bots/b" });
  const push = await sendAs(user.id, "OFFER", "push", { kind: "posting", id: "p" });
  assert.deepEqual(push.recipients, [PUSH_TOKEN]);
  const sources = (await db.pg.query("SELECT title, source FROM notifications WHERE user_id = $1::uuid ORDER BY title", [user.id])).rows
    .map((r) => `${r.title}:${r.source}`);
  assert.deepEqual(sources, ["bot:bot", "push:push"]);
});

test("notification list and unread count filter by source", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user } = await setup();
  await sendAs(user.id, "AI_DONE", "bot", { kind: "bot", id: "b" });
  await sendAs(user.id, "OFFER", "push", { kind: "posting", id: "p" });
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

test("logout deletes only the given device token of the given app, and and a token-less logout deletes nothing for push-bot but all rows for the Push app", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const refresh = async (userId: string) => {
    const token = `rt-${crypto.randomUUID()}`;
    await db!.pg.query(
      "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) VALUES ($1::uuid, $2::uuid, $3, now() + interval '1 day')",
      [crypto.randomUUID(), userId, await sha256Hex(token)]);
    return token;
  };
  const logout = (body: Record<string, string>) => handle(new Request("https://core.example/api/v1/auth/logout", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), { APP_ENV: "production" }, { query: db!.pg.query, now: () => new Date("2026-11-13T00:00:00.000Z") });
  const left = async (userId: string) => (await db!.pg.query("SELECT token FROM user_devices WHERE user_id = $1::uuid ORDER BY token", [userId])).rows.map((r) => String(r.token));

  const { user, register } = await setup();
  assert.equal((await logout({ refreshToken: await refresh(user.id), app: "push-bot" })).status, 204);
  assert.deepEqual(await left(user.id), [BOT_TOKEN, PUSH_TOKEN]);

  assert.equal((await logout({ refreshToken: await refresh(user.id), pushToken: PUSH_TOKEN, app: "push-bot" })).status, 204);
  assert.deepEqual(await left(user.id), [BOT_TOKEN, PUSH_TOKEN]);

  // The Push app sends only refreshToken (no app, no pushToken): it keeps deleting all its rows, never the Bot's.
  assert.equal((await logout({ refreshToken: await refresh(user.id) })).status, 204);
  assert.deepEqual(await left(user.id), [BOT_TOKEN]);
  await register(PUSH_TOKEN);

  assert.equal((await logout({ refreshToken: await refresh(user.id), pushToken: BOT_TOKEN, app: "push-bot" })).status, 204);
  assert.deepEqual(await left(user.id), [PUSH_TOKEN]);
  await register(BOT_TOKEN, "push-bot");

  assert.equal((await logout({ refreshToken: await refresh(user.id), app: "ipad" })).status, 400);
  assert.deepEqual(await left(user.id), [BOT_TOKEN, PUSH_TOKEN]);
});

test("marking the account for deletion removes every app's devices, and a device can register again afterwards", async (t) => {
  if (!db) {return t.skip(SKIP);}
  const { user, register } = await setup();
  const other = await db.person("FREE");
  await db.call(other, "POST", "/me/devices", { token: "ExponentPushToken[other]", platform: "ios" });
  const ctx = ctxFor({ query: db.pg.query, transaction: db.pg.transaction, fetch: async () => new Response("{}") });
  await markForDeletion({ ...ctx, user: { ...ctx.user, id: user.id } });
  const tokens = async (id: string) => (await db!.pg.query("SELECT token FROM user_devices WHERE user_id = $1::uuid", [id])).rows.map((r) => String(r.token));
  assert.deepEqual(await tokens(user.id), []);
  assert.deepEqual(await tokens(other.id), ["ExponentPushToken[other]"]);
  assert.equal((await register(BOT_TOKEN, "push-bot")).status, 201);
  assert.deepEqual(await tokens(user.id), [BOT_TOKEN]);
});
