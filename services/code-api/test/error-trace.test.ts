import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { CodeSession } from "../src/durable.ts";
import { HttpError, errorOf } from "../src/http.ts";
import { SessionRuntime } from "../src/session.ts";
import { Hub, sse } from "../src/session-hub.ts";
import { MemoryStore } from "../src/store.ts";

const AT = "2026-10-21T00:00:00.000Z";
const USER = "12345678-1234-5678-1234-567812345678";

const logged = (t: TestContext) => {
  const log = t.mock.method(console, "error", () => undefined);
  return () => log.mock.calls.map((call) => String(call.arguments[0]));
};

const toolsOf = () => ({ secret: "a-secret-of-this-test", origin: "https://core.example", fetchImpl: fetch, nowMs: () => Date.parse(AT) });

const sessionOf = async (store: MemoryStore): Promise<string> => {
  const id = crypto.randomUUID();
  await store.insertSession({
    id, ownerUserId: USER, title: "Code", repoFullName: null, conversationId: null, approvalId: null, botId: null, model: null, idempotencyKey: null, at: AT,
  });
  return id;
};

test("a thrown 5xx leaves one line with its code and request id, and no message", (t) => {
  const lines = logged(t);
  errorOf(new HttpError(500, "INTERNAL", "text of the person"), "req_trace");
  errorOf(new HttpError(404, "NOT_FOUND", "resource not found"), "req_trace");
  assert.equal(lines().length, 1);
  assert.match(lines()[0] ?? "", /^code-api answered 500 INTERNAL rid=req_trace: /);
  assert.doesNotMatch(lines()[0] ?? "", /text of the person/);
});

test("a sandbox that cannot be set up leaves a line", async (t) => {
  const lines = logged(t);
  const session = new CodeSession({ waitUntil: () => undefined }, { DATABASE_URL: "postgres://user@localhost/db" });
  const res = await session.fetch(new Request("https://code-session/message", { method: "POST" }));
  assert.equal(res.status, 500);
  assert.equal(lines().filter((line) => line.startsWith("code sandbox not set up: ")).length, 1);
});

test("an event stream that cannot read the store leaves a line", async (t) => {
  const lines = logged(t);
  const store = new MemoryStore();
  store.eventsAfter = () => Promise.reject(new Error("store down"));
  const res = sse(new Hub(), store, () => new Date(AT), "s1", 0, "req_trace");
  await assert.rejects(async () => res.text());
  assert.equal(lines().filter((line) => line.startsWith("code session s1 events not streamed: ")).length, 1);
});

test("a run that ends on an unexpected error leaves a line", async (t) => {
  const lines = logged(t);
  const store = new MemoryStore();
  const id = await sessionOf(store);
  const runtime = new SessionRuntime(store, { run: () => Promise.reject(new Error("text of the person")) }, () => new Date(AT),
    toolsOf());
  const res = await runtime.fetch(new Request("https://code.example/message", {
    method: "POST",
    headers: { "x-push-act-as": USER, "x-code-session": id, "content-type": "application/json" },
    body: JSON.stringify({ text: "hello" }),
  }));
  await res.text();
  const failed = lines().filter((line) => line.startsWith(`code session ${id} run failed: `));
  assert.equal(failed.length, 1);
  assert.doesNotMatch(failed[0] ?? "", /text of the person/);
});
