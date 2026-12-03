import assert from "node:assert/strict";
import { test } from "node:test";

import { deliverPush, navigateOf } from "../src/push/notifier.ts";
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

test("a push-bot device gets the target as data.navigate; the Push app's data stays the target", async () => {
  const data = await send({ kind: "bot", id: "b1" });
  assert.deepEqual(data["push-app"], { kind: "bot", id: "b1" });
  assert.deepEqual(data["bot-app"], { kind: "bot", id: "b1", navigate: "/notification/bot/b1" });
});

test("navigate escapes the target and needs a kind", () => {
  assert.equal(navigateOf({ kind: "posting", id: "a/b c" }), "/notification/posting/a%2Fb%20c");
  assert.equal(navigateOf({ kind: "conversation" }), "/notification/conversation/");
  assert.equal(navigateOf({ id: "x" }), null);
});
