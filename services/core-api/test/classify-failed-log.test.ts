// A classifier that cannot be reached or read leaves things unclassified, and the log hears of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyWithAi } from "../src/mail-classification.ts";
import { classifyEvents } from "../src/routes/event-wakeups.ts";
import { USER, ctxFor, recorder } from "../test-support/recorder.ts";

const ENV = { APP_ENV: "production", AI_ORIGIN: "https://ai.example" };
const down = async (): Promise<Response> => { throw new Error("secret words"); };
const refusing = async (): Promise<Response> => new Response("secret words", { status: 500 });
const unreadable = async (): Promise<Response> => new Response("secret words");

test("an unreachable or refusing classifier is logged, without the content", async (t) => {
  const lines: Array<string> = [];
  t.mock.method(console, "error", (...args: Array<unknown>) => { lines.push(args.join(" ")); });
  const mail = [{ id: "m1", sender: "a@b.example", subject: "secret words", snippet: "" }];
  const events = [{ id: "e1", at: "2026-01-01T00:00:00Z", eventKey: "k", service: "GMAIL" as const, eventType: "mail", title: "secret words", snippet: "", sender: "" }];
  for (const fetch of [down, refusing, unreadable]) {
    const ctx = ctxFor({ query: recorder().query, fetch }, ENV);
    assert.equal((await classifyWithAi(ctx, mail)).size, 0);
    assert.equal(await classifyEvents(ctx, USER, events), null);
  }
  const said = lines.join("\n");
  assert.equal(said.match(/mail classification failed: 1 left unclassified/g)?.length, 3);
  assert.equal(said.match(/event classification failed: 1 not decided/g)?.length, 3);
  assert.doesNotMatch(said, /secret words|b\.example/);
});
