import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { MockRunner } from "../src/runner.ts";
import { localHost, SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEnv } from "../src/types.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const tools: ToolEnv = { secret: "", origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime() };

function app(runner = new MockRunner()) {
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  const deps: CodeDeps = { store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime() };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET };
  return {
    store,
    runner,
    call: (request: Request) => handle(request, env, deps),
  };
}

async function read<T>(res: Response): Promise<T> {
  const value: T = await res.json();
  return value;
}

async function text(res: Response): Promise<string> {
  return Promise.race([
    res.text(),
    new Promise<string>((_, reject) => {
      setTimeout(() => { reject(new Error("stream timeout")); }, 2000);
    }),
  ]);
}

test("health does not require a signature", async () => {
  const res = await app().call(new Request("https://code-api.internal/healthz"));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), JSON.stringify({ data: { status: "ok" } }));
});

test("creating, listing, and reading a session follows the signed user", async () => {
  const api = app();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Handler", repoFullName: "push/app", text: "ship it" }), { key: "create-1" }));
  assert.equal(created.status, 201);
  const body = await read<{ data: { id: string; status: string; path: string; repoFullName: string } }>(created);
  assert.ok(body.data.status === "running" || body.data.status === "completed");
  assert.equal(body.data.path, `/code/${body.data.id}`);
  assert.equal(body.data.repoFullName, "push/app");
  const replay = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Handler", text: "ship it" }), { key: "create-1" }));
  assert.equal(replay.status, 200);
  assert.equal((await read<{ data: { id: string } }>(replay)).data.id, body.data.id);

  const listed = await api.call(await signedRequest("GET", "/api/v1/code/sessions", ""));
  assert.equal(listed.status, 200);
  const list = await read<{ data: Array<{ id: string }> }>(listed);
  assert.equal(list.data.length, 1);

  const one = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${body.data.id}`, ""));
  assert.equal(one.status, 200);
  const stranger = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${body.data.id}`, "", { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
  assert.equal(stranger.status, 404);
});

test("an internal create is rejected for a user audience and a mismatched user", async () => {
  const api = app();
  const userAudience = await api.call(await signedRequest("POST", "/internal/code/sessions", JSON.stringify({ userId: USER, title: "From card" })));
  assert.equal(userAudience.status, 401);
  const mismatch = await api.call(await signedRequest(
    "POST",
    "/internal/code/sessions",
    JSON.stringify({ userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "From card" }),
    { audience: "internal" },
  ));
  assert.equal(mismatch.status, 403);
  const ok = await api.call(await signedRequest(
    "POST",
    "/internal/code/sessions",
    JSON.stringify({ userId: USER, title: "From card", conversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", approvalId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", prompt: "Code 세션에서 진행" }),
    { audience: "internal", key: "approval:cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
  ));
  assert.equal(ok.status, 201);
  const body = await read<{ data: { title: string; path: string; conversationId: string } }>(ok);
  assert.equal(body.data.title, "From card");
  assert.equal(body.data.conversationId, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  assert.match(body.data.path, /^\/code\//);
});

test("plugin routes install, disable, and keep an uninstalled default off", async () => {
  const api = app();
  const listed = await api.call(await signedRequest("GET", "/api/v1/code/plugins", ""));
  assert.equal(listed.status, 200);
  const catalog = await read<{ data: Array<{ id: string; installed: boolean; enabled: boolean }> }>(listed);
  assert.equal(catalog.data.find((plugin) => plugin.id === "push-app")?.enabled, true);
  assert.equal(catalog.data.find((plugin) => plugin.id === "superpowers")?.installed, false);

  const installed = await api.call(await signedRequest("POST", "/api/v1/code/plugins/superpowers/install", "{}"));
  assert.equal(installed.status, 200);
  assert.equal((await read<{ data: { enabled: boolean } }>(installed)).data.enabled, true);

  const disabled = await api.call(await signedRequest("POST", "/api/v1/code/plugins/push-app/disable", ""));
  assert.equal(disabled.status, 200);
  const disabledBody = await read<{ data: { installed: boolean; enabled: boolean } }>(disabled);
  assert.equal(disabledBody.data.installed, true);
  assert.equal(disabledBody.data.enabled, false);

  const removed = await api.call(await signedRequest("POST", "/api/v1/code/plugins/push-app/uninstall", ""));
  assert.equal((await read<{ data: { installed: boolean } }>(removed)).data.installed, false);
  const after = await api.call(await signedRequest("GET", "/api/v1/code/plugins", ""));
  assert.equal((await read<{ data: Array<{ id: string; installed: boolean }> }>(after)).data.find((plugin) => plugin.id === "push-app")?.installed, false);
});

test("a signed message stream runs the mock and an unsigned one does not", async () => {
  const mock = new MockRunner();
  const api = app(mock);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Stream" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const stream = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "edit the file" })));
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const body = await text(stream);
  assert.match(body, /mock runner finished/);
  assert.equal(mock.seen[0]?.prompt, "edit the file");
  assert.equal(mock.seen[0]?.plugins.some((plugin) => plugin.id === "push-app"), true);

  const open = await api.call(new Request(`https://code-api.internal/api/v1/code/sessions/${id}/messages/stream`, {
    method: "POST",
    body: JSON.stringify({ text: "nope" }),
  }));
  assert.equal(open.status, 401);
});

test("a failed start is deleted so the same idempotency key runs on retry", async () => {
  const store = new MemoryStore();
  const mock = new MockRunner();
  const runtime = new SessionRuntime(store, mock, () => NOW, tools);
  let fail = true;
  const deps: CodeDeps = {
    store,
    host: {
      fetch: async (request) => {
        if (fail && new URL(request.url).pathname === "/start") {
          fail = false;
          return new Response("nope", { status: 500 });
        }
        return runtime.fetch(request);
      },
    },
    now: () => NOW,
    nowMs: () => NOW.getTime(),
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET };
  const body = JSON.stringify({
    userId: USER,
    title: "From card",
    prompt: "Code 세션에서 진행",
  });
  const key = "approval:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const first = await handle(await signedRequest("POST", "/internal/code/sessions", body, { audience: "internal", key }), env, deps);
  assert.equal(first.status, 500);
  assert.equal(await store.findByIdempotency(USER, key), null);
  assert.equal(mock.seen.length, 0);

  const second = await handle(await signedRequest("POST", "/internal/code/sessions", body, { audience: "internal", key }), env, deps);
  assert.equal(second.status, 201);
  for (let i = 0; i < 50 && mock.seen.length < 1; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.equal(mock.seen.length, 1);
  assert.equal(mock.seen[0]?.prompt, "Code 세션에서 진행");
  const created = await read<{ data: { id: string; status: string } }>(second);
  assert.ok(created.data.status === "running" || created.data.status === "completed");
  const replay = await handle(await signedRequest("POST", "/internal/code/sessions", body, { audience: "internal", key }), env, deps);
  assert.equal(replay.status, 200);
  assert.equal((await read<{ data: { id: string } }>(replay)).data.id, created.data.id);
  assert.equal(mock.seen.length, 1);
});

test("reading a session pages messages and events", async () => {
  const api = app();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Log" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  for (let i = 0; i < 5; i += 1) {
    await api.store.addMessage({
      id: crypto.randomUUID(), sessionId: id, role: "user", body: `m${i}`, at: "2026-12-12T00:00:00.000Z",
    });
    await api.store.addEvent({
      sessionId: id, kind: "token", payload: { text: String(i) }, at: "2026-12-12T00:00:00.000Z",
    });
  }
  const page = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}?limit=2&after=1&before=4`, ""));
  assert.equal(page.status, 200);
  const body = await read<{ data: { messages: Array<{ body: string }>; events: Array<{ seq: number }> } }>(page);
  assert.deepEqual(body.data.events.map((event) => event.seq), [2, 3]);
  assert.deepEqual(body.data.messages.map((message) => message.body), ["m3", "m4"]);

  const latest = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}?limit=2`, ""));
  assert.equal(latest.status, 200);
  const tail = await read<{ data: { events: Array<{ seq: number; payload: { text?: string } }> } }>(latest);
  assert.deepEqual(tail.data.events.map((event) => event.seq), [4, 5]);
  assert.deepEqual(tail.data.events.map((event) => event.payload.text), ["3", "4"]);
});
