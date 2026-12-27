import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import type { CodeDeps } from "../src/handler.ts";
import { toolEnv } from "../src/durable.ts";
import { allowedModels } from "../src/models.ts";
import { MemoryNonceStore } from "../src/nonce.ts";
import type { TransferState } from "../src/transfer.ts";
import { MockRunner } from "./mock-runner.ts";
import { localHost, SessionRuntime } from "../src/session.ts";
import type { ToolEnv } from "../src/session-values.ts";
import { MemoryStore } from "../src/store.ts";
import type { CodeEnv } from "../src/types.ts";
import { NOW, SECRET, USER, signedRequest } from "./sign.ts";

const tools: ToolEnv = { secret: "", origin: "", fetchImpl: fetch, nowMs: () => NOW.getTime() };

const noop = (): void => {};

function app(runner = new MockRunner()) {
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  const deps: CodeDeps = {
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
    store,
    host: localHost(runtime),
    now: () => NOW,
    nowMs: () => NOW.getTime(),
    nonces: new MemoryNonceStore(),
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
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

test("session create, list, and read expose the last run outcome and endedAt", async () => {
  const api = app();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Outcome", text: "ship it" })));
  assert.equal(created.status, 201);
  const body = await read<{ data: { id: string; outcome: string | null; endedAt: string | null } }>(created);
  assert.ok("outcome" in body.data);
  assert.ok("endedAt" in body.data);

  let detail: { data: { status: string; outcome: string | null; endedAt: string | null } } | null = null;
  for (let i = 0; i < 100; i += 1) {
    const res = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${body.data.id}`, ""));
    detail = await read<{ data: { status: string; outcome: string | null; endedAt: string | null } }>(res);
    if (detail.data.status === "completed") {break;}
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  assert.equal(detail?.data.status, "completed");
  assert.equal(detail?.data.outcome, "succeeded");
  assert.equal(detail?.data.endedAt, NOW.toISOString());

  const listed = await api.call(await signedRequest("GET", "/api/v1/code/sessions", ""));
  const list = await read<{ data: Array<{ id: string; outcome: string | null; endedAt: string | null }> }>(listed);
  assert.deepEqual(
    list.data.map((session) => ({ id: session.id, outcome: session.outcome, endedAt: session.endedAt })),
    [{ id: body.data.id, outcome: "succeeded", endedAt: NOW.toISOString() }],
  );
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

test("plugin routes install, disable and uninstall, and answer 404 for Push App", async () => {
  const api = app();
  const listed = await api.call(await signedRequest("GET", "/api/v1/code/plugins", ""));
  assert.equal(listed.status, 200);
  const catalog = await read<{ data: Array<{ id: string; installed: boolean; enabled: boolean }> }>(listed);
  assert.equal(catalog.data.some((plugin) => plugin.id === "push-app"), false);
  assert.equal(catalog.data.find((plugin) => plugin.id === "superpowers")?.installed, false);

  const installed = await api.call(await signedRequest("POST", "/api/v1/code/plugins/superpowers/install", "{}"));
  assert.equal(installed.status, 200);
  assert.equal((await read<{ data: { enabled: boolean } }>(installed)).data.enabled, true);

  const disabled = await api.call(await signedRequest("POST", "/api/v1/code/plugins/superpowers/disable", ""));
  assert.equal(disabled.status, 200);
  const disabledBody = await read<{ data: { installed: boolean; enabled: boolean } }>(disabled);
  assert.equal(disabledBody.data.installed, true);
  assert.equal(disabledBody.data.enabled, false);

  const removed = await api.call(await signedRequest("POST", "/api/v1/code/plugins/superpowers/uninstall", ""));
  assert.equal((await read<{ data: { installed: boolean } }>(removed)).data.installed, false);
  const after = await api.call(await signedRequest("GET", "/api/v1/code/plugins", ""));
  assert.equal((await read<{ data: Array<{ id: string; installed: boolean }> }>(after)).data.find((plugin) => plugin.id === "superpowers")?.installed, false);
  for (const action of ["enable", "disable", "uninstall"]) {
    assert.equal((await api.call(await signedRequest("POST", `/api/v1/code/plugins/push-app/${action}`, ""))).status, 404, action);
  }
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
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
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
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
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

test("a dot path in repoFullName is rejected and a normal name is kept", async () => {
  const api = app();
  const bad = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Repo", repoFullName: "owner/.." })));
  assert.equal(bad.status, 400);
  const dotted = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Repo", repoFullName: "../secret" })));
  assert.equal(dotted.status, 400);
  const ok = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Repo", repoFullName: "push/app.repo" })));
  assert.equal(ok.status, 201);
  assert.equal((await read<{ data: { repoFullName: string } }>(ok)).data.repoFullName, "push/app.repo");
});

test("a bad percent-encoding in a plugin id is a 404", async () => {
  const api = app();
  const res = await api.call(await signedRequest("POST", "/api/v1/code/plugins/%/install", "{}"));
  assert.equal(res.status, 404);
});

test("a GPT model needs the current AI transfer notice, on create and on a follow-up; other models do not", async () => {
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, new MockRunner(), () => NOW, tools);
  let transfer: TransferState = { agreed: true, needs: "2.0" };
  const deps: CodeDeps = {
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(),
    termsOf: async () => "1.4", transferOf: () => Promise.resolve(transfer), nonces: new MemoryNonceStore(),
    keyStateOf: async () => null,
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const send = async (path: string, body: { title?: string; model?: string; text?: string }) => handle(await signedRequest("POST", path, JSON.stringify(body)), env, deps);
  const gpt = { title: "GPT", model: "openai/gpt-6-luna" };
  type Refused = { error: { code: string; details: { version?: string } | null } };

  const old = await send("/api/v1/code/sessions", gpt);
  assert.equal(old.status, 403);
  const refused = await read<Refused>(old);
  assert.deepEqual([refused.error.code, refused.error.details?.version], ["AI_TRANSFER_UPDATE_REQUIRED", "2.0"]);
  assert.equal((await send("/api/v1/code/sessions", { title: "Claude", model: "anthropic/claude-haiku-5-5" })).status, 201);

  transfer = { agreed: true, needs: null };
  const made = await send("/api/v1/code/sessions", gpt);
  assert.equal(made.status, 201);
  const { data: session } = await read<{ data: { id: string } }>(made);
  transfer = { agreed: false, needs: "2.0" };
  const follow = await send(`/api/v1/code/sessions/${session.id}/messages/stream`, { text: "go on" });
  assert.equal(follow.status, 403);
  assert.equal((await read<Refused>(follow)).error.code, "CONSENT_REQUIRED");
});

test("a live BASIC plan is refused when the signature still says PRO", async () => {
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, new MockRunner(), () => NOW, tools);
  const deps: CodeDeps = {
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
    store,
    host: localHost(runtime),
    now: () => NOW,
    nowMs: () => NOW.getTime(),
    planOf: () => Promise.resolve("BASIC"),
    nonces: new MemoryNonceStore(),
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const res = await handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Downgraded" })), env, deps);
  assert.equal(res.status, 403);
  const body = await read<{ error: { code: string } }>(res);
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal((await store.listSessions(USER, 10)).length, 0);
});

test("without the AI transfer agreement no session starts, and the next message of a running session is 403 for every model", async () => {
  const store = new MemoryStore();
  const runner = new MockRunner();
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  let agreed = true;
  const deps: CodeDeps = {
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(), termsOf: async () => "1.4", transferOf: async () => ({ agreed, needs: null }), keyStateOf: async () => null,
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const created = await handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Agreed" })), env, deps);
  assert.equal(created.status, 201);
  const { id } = (await read<{ data: { id: string } }>(created)).data;

  agreed = false;
  const refused = [
    handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Refused" })), env, deps),
    handle(await signedRequest("POST", "/internal/code/sessions", JSON.stringify({ userId: USER, title: "Refused" }), { audience: "internal" }), env, deps),
  ];
  for (const model of [undefined, ...allowedModels("ULTRA")]) {
    refused.push(handle(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "go on", model })), env, deps));
  }
  for (const res of await Promise.all(refused)) {
    assert.equal(res.status, 403);
    assert.equal((await read<{ error: { code: string } }>(res)).error.code, "CONSENT_REQUIRED");
  }
  assert.equal((await store.listSessions(USER, 10)).length, 1);
  assert.equal((await store.listMessages(id, 10)).length, 0);
  assert.equal((await handle(await signedRequest("GET", `/api/v1/code/sessions/${id}`, ""), env, deps)).status, 200);
});

test("a missing nonce is 401, a replayed nonce is 409 REPLAYED, and distinct nonces both run", async () => {
  const api = app();
  const path = "/api/v1/code/plugins/pstack/install";
  const body = "{}";
  const missing = await api.call(await signedRequest("POST", path, body, { nonce: "" }));
  assert.equal(missing.status, 401);
  assert.equal((await read<{ error: { code: string } }>(missing)).error.code, "UNAUTHENTICATED");

  const nonce = crypto.randomUUID();
  const first = await api.call(await signedRequest("POST", path, body, { nonce }));
  assert.equal(first.status, 200);
  const replay = await api.call(await signedRequest("POST", path, body, { nonce }));
  assert.equal(replay.status, 409);
  assert.equal((await read<{ error: { code: string } }>(replay)).error.code, "REPLAYED");

  const other = await api.call(await signedRequest("POST", path, body, { nonce: crypto.randomUUID() }));
  assert.equal(other.status, 200);
});

test("the same message stream cannot be replayed inside the signature window", async () => {
  const mock = new MockRunner();
  const api = app(mock);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Replay" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const body = JSON.stringify({ text: "edit once" });
  const nonce = crypto.randomUUID();
  const first = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, body, { nonce }));
  assert.equal(first.status, 200);
  await text(first);
  const second = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, body, { nonce }));
  assert.equal(second.status, 409);
  assert.equal((await read<{ error: { code: string } }>(second)).error.code, "REPLAYED");
  assert.equal(mock.seen.length, 1);
});

test("a session takes the plan default model and the latest message model wins", async () => {
  const mock = new MockRunner();
  const api = app(mock);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Models" })));
  assert.equal(created.status, 201);
  const session = (await read<{ data: { id: string; model: string | null } }>(created)).data;
  assert.equal(session.model, "anthropic/claude-sonnet-5-5");
  await text(await api.call(await signedRequest("POST", `/api/v1/code/sessions/${session.id}/messages/stream`, JSON.stringify({ text: "start" }))));
  assert.equal(mock.seen[0]?.model, "anthropic/claude-sonnet-5-5");

  const stream = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${session.id}/messages/stream`, JSON.stringify({ text: "next", model: "anthropic/claude-haiku-5-5" })));
  await text(stream);
  assert.equal(mock.seen[1]?.model, "anthropic/claude-haiku-5-5");
  const read1 = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${session.id}`, ""));
  assert.equal((await read<{ data: { model: string } }>(read1)).data.model, "anthropic/claude-haiku-5-5");

  const kept = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${session.id}/messages/stream`, JSON.stringify({ text: "again" })));
  await text(kept);
  assert.equal(mock.seen[2]?.model, "anthropic/claude-haiku-5-5");
});

test("ULTRA defaults to opus and a model can be chosen on create", async () => {
  const api = app();
  const ultra = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "U" }), { plan: "ULTRA" }));
  assert.equal((await read<{ data: { model: string } }>(ultra)).data.model, "anthropic/claude-opus-5-5");
  const picked = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "P", model: "openai/gpt-6-luna" })));
  assert.equal((await read<{ data: { model: string } }>(picked)).data.model, "openai/gpt-6-luna");
  const terra = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "T", model: "openai/gpt-6.1-terra" }), { plan: "ULTRA" }));
  assert.equal((await read<{ data: { model: string } }>(terra)).data.model, "openai/gpt-6.1-terra");
});

test("a model above the plan is 403 MODEL_NOT_ALLOWED and an unknown model is 400", async () => {
  const api = app();
  const above = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "A", model: "anthropic/claude-opus-5-5" })));
  assert.equal(above.status, 403);
  const error = (await read<{ error: { code: string; details: { requiredPlan: string } } }>(above)).error;
  assert.equal(error.code, "MODEL_NOT_ALLOWED");
  assert.equal(error.details.requiredPlan, "ULTRA");
  const listed = await api.call(await signedRequest("GET", "/api/v1/code/sessions", ""));
  assert.equal((await read<{ data: Array<unknown> }>(listed)).data.length, 0);

  const unknown = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "B", model: "luna" })));
  assert.equal(unknown.status, 400);
  const dropped = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "B", model: "anthropic/claude-fable-5-1" }), { plan: "ULTRA" }));
  assert.equal(dropped.status, 400);
  const terra = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "T", model: "openai/gpt-6.1-terra" })));
  assert.equal(terra.status, 403);
  assert.equal((await read<{ error: { details: { requiredPlan: string } } }>(terra)).error.details.requiredPlan, "ULTRA");

  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "C" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const message = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "x", model: "anthropic/claude-opus-5-5" })));
  assert.equal(message.status, 403);
  assert.equal((await read<{ error: { code: string } }>(message)).error.code, "MODEL_NOT_ALLOWED");
});

test("session files come from core as the session user, filtered and capped", async () => {
  const seen: Array<{ url: string; actAs: string | null }> = [];
  const coreFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    seen.push({ url, actAs: new Headers(init?.headers).get("x-push-act-as") });
    return Response.json({ data: [
      ...Array.from({ length: 60 }, (_, i) => ({ path: `src/f${i}.ts`, kind: "file" })),
      { path: "bad", kind: "symlink" },
    ] });
  };
  const store = new MemoryStore();
  const runtime = new SessionRuntime(store, new MockRunner(), () => NOW, tools);
  const deps: CodeDeps = {
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
    tools: { secret: "core-secret", origin: "https://gateway.example", fetchImpl: coreFetch, nowMs: () => NOW.getTime() },
  };
  const call = (request: Request) => handle(request, { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" }, deps);
  const created = await call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "F", repoFullName: "push-dot/demo" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;

  const listed = await call(await signedRequest("GET", `/api/v1/code/sessions/${id}/files?query=src`, ""));
  assert.equal(listed.status, 200);
  const files = (await read<{ data: Array<{ path: string; kind: string }> }>(listed)).data;
  assert.equal(files.length, 50);
  assert.deepEqual(files[0], { path: "src/f0.ts", kind: "file" });
  assert.equal(seen[0]?.url, "https://gateway.example/api/v1/integrations/github/repo-files?repo=push-dot%2Fdemo&query=src");
  assert.equal(seen[0]?.actAs, USER);

  const stranger = await call(await signedRequest("GET", `/api/v1/code/sessions/${id}/files`, "", { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
  assert.equal(stranger.status, 404);

  const bare = await call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "NoRepo" })));
  const bareId = (await read<{ data: { id: string } }>(bare)).data.id;
  const none = await call(await signedRequest("GET", `/api/v1/code/sessions/${bareId}/files`, ""));
  assert.deepEqual((await read<{ data: Array<unknown> }>(none)).data, []);
  assert.equal(seen.length, 1);
});

test("tool calls use the CORE binding even when CORE_ORIGIN is set", () => {
  const binding = { fetch: (_: Request) => Promise.resolve(new Response("{}")) };
  const env: CodeEnv = { CORE: binding, CORE_ORIGIN: "https://gateway.example", INTERNAL_API_SECRET: "s" };
  const picked = toolEnv(env, fetch, () => 0);
  assert.equal(picked.origin, "");
  assert.equal(picked.binding, binding);
  assert.equal(toolEnv({ CORE_ORIGIN: "https://gateway.example" }, fetch, () => 0).origin, "https://gateway.example");
});

test("publish: GET reads the session's publish for its owner, approve needs an Idempotency-Key, discard reaches the session", async () => {
  const api = app();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Gate", repoFullName: "push/app" }), { key: "gate-1" }));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const none = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}/publish`, ""));
  assert.equal(none.status, 404);
  assert.equal((await read<{ error: { code: string } }>(none)).error.code, "NO_PUBLISH");
  await api.store.putPublish({
    id: "9b2f1c3d-0000-4000-8000-000000000001", sessionId: id, runId: "9b2f1c3d-0000-4000-8000-000000000002", status: "PENDING",
    repo: "push/app", branch: "push/code-0f3c2a1b", baseBranch: "main", commitSha: "c0ffee1", title: "t", summary: "s",
    files: [{ path: "a.ts", status: "modified", added: 2, removed: 1 }], diff: "diff --git a/a.ts b/a.ts\n", diffTruncated: false,
    objectKey: "k", prUrl: null, publishedAs: null, error: null, idempotencyKey: null, createdAt: "2026-12-16T00:00:00.000Z", publishedAt: null,
  });
  const found = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}/publish`, ""));
  assert.equal(found.status, 200);
  const body = await read<{ data: { status: string; totals: unknown; pullRequest: unknown; publishedAs: unknown; branch: string } }>(found);
  assert.equal(body.data.status, "PENDING");
  assert.deepEqual(body.data.totals, { files: 1, added: 2, removed: 1 });
  assert.equal(body.data.pullRequest, null);
  assert.equal(body.data.publishedAs, null);
  const stranger = await api.call(await signedRequest("GET", `/api/v1/code/sessions/${id}/publish`, "", { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
  assert.equal(stranger.status, 404);
  const noKey = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/publish/approve`, "{}"));
  assert.equal(noKey.status, 400);
  // The mock runner cannot push, so approve answers 503 and the publish stays pending.
  const approve = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/publish/approve`, "{}", { key: "approve-1" }));
  assert.equal(approve.status, 503);
  const discarded = await api.call(await signedRequest("POST", `/api/v1/code/sessions/${id}/publish/discard`, "{}"));
  assert.equal(discarded.status, 200);
  assert.equal((await read<{ data: { status: string } }>(discarded)).data.status, "DISCARDED");
  assert.deepEqual(await api.store.pendingPurges(10, "9999"), ["k"]);
});

test("the client's abort reaches the session host on a message stream", async () => {
  const store = new MemoryStore();
  const signals: Array<AbortSignal> = [];
  const deps: CodeDeps = {
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
    store,
    host: {
      fetch: async (request) => {
        signals.push(request.signal);
        return data204(request);
      },
    },
    now: () => NOW,
    nowMs: () => NOW.getTime(),
    nonces: new MemoryNonceStore(),
  };
  const created = await handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Abort" })), { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" }, deps);
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const client = new AbortController();
  const signed = await signedRequest("POST", `/api/v1/code/sessions/${id}/messages/stream`, JSON.stringify({ text: "go" }));
  await handle(new Request(signed, { signal: client.signal }), { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" }, deps);
  const seen = signals.at(-1);
  assert.ok(seen);
  assert.equal(seen.aborted, false);
  client.abort();
  assert.equal(seen.aborted, true);
});

function data204(_request: Request): Response {
  return new Response(null, { status: 204 });
}

test("Code is off on production until CODE_ENABLED: nothing starts, reading still works", async () => {
  const store = new MemoryStore();
  const deps: CodeDeps = {
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }),
    keyStateOf: async () => null,
    store, host: localHost(new SessionRuntime(store, new MockRunner(), () => NOW, tools)),
    now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, APP_ENV: "production" };
  const refused = await handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Off" }), { key: "off-1" }), env, deps);
  assert.equal(refused.status, 403);
  assert.equal((await read<{ error: { code: string } }>(refused)).error.code, "CODE_UNAVAILABLE");
  const listed = await handle(await signedRequest("GET", "/api/v1/code/sessions", ""), env, deps);
  assert.equal(listed.status, 200);
  assert.deepEqual((await read<{ data: Array<unknown> }>(listed)).data, []);
});

test("reading a session says whether a run used the person's own key, to its owner only", async () => {
  const api = app();
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Key" })));
  const id = (await read<{ data: { id: string } }>(created)).data.id;
  const get = async (path: string, extra: Parameters<typeof signedRequest>[3] = {}) => {
    const res = await api.call(await signedRequest("GET", path, "", extra));
    return { status: res.status, body: await read<{ data?: { usedOwnKey?: boolean; keySource?: string } }>(res) };
  };
  assert.equal((await get(`/api/v1/code/sessions/${id}`)).body.data?.usedOwnKey, false);
  api.store.ownKeySessions.add(id);
  const used = (await get(`/api/v1/code/sessions/${id}`)).body.data;
  // The session is on credits, and the earlier run on the own key still counts.
  assert.deepEqual([used?.usedOwnKey, used?.keySource], [true, "CREDITS"]);
  const stranger = await get(`/api/v1/code/sessions/${id}`, { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  assert.deepEqual([stranger.status, stranger.body.data], [404, undefined]);
  const list = await read<{ data: Array<object> }>(await api.call(await signedRequest("GET", "/api/v1/code/sessions", "")));
  assert.equal(list.data.length, 1);
  assert.equal("usedOwnKey" in (list.data[0] ?? {}), false);
});

test("own key: the source is chosen like the model, needs a saved key of the model's company, and never falls back", async () => {
  const store = new MemoryStore();
  const runner = new MockRunner();
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  let state: "OK" | "REFUSED" | null = null;
  const deps: CodeDeps = {
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async (_userId, company) => (company === "ANTHROPIC" ? state : null),
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  type Answer = { data?: { id: string; keySource: string }; error?: { code: string; details: { company?: string; reason?: string } | null } };
  const send = async (path: string, body: Record<string, string>, extra: Parameters<typeof signedRequest>[3] = {}) => {
    const res = await handle(await signedRequest("POST", path, JSON.stringify(body), extra), env, deps);
    if (res.headers.get("content-type")?.startsWith("text/event-stream")) {return { status: res.status, body: {}, text: await text(res) };}
    return { status: res.status, body: await read<Answer>(res), text: "" };
  };
  const own = { title: "Own", keySource: "OWN_KEY", model: "anthropic/claude-sonnet-5-5" };
  const none = await send("/api/v1/code/sessions", own);
  assert.deepEqual([none.status, none.body.error?.code, none.body.error?.details], [409, "CODE_KEY_REQUIRED", { company: "ANTHROPIC" }]);
  state = "REFUSED";
  assert.equal((await send("/api/v1/code/sessions", own)).body.error?.code, "CODE_KEY_REFUSED");
  state = "OK";
  const credits = await send("/api/v1/code/sessions", { ...own, model: "deepseek/deepseek-v4.1-flash-1017" });
  assert.deepEqual([credits.status, credits.body.error?.code, credits.body.error?.details?.reason], [403, "MODEL_NOT_ALLOWED", "OWN_KEY"]);
  assert.equal((await send("/api/v1/code/sessions", { ...own, keySource: "MINE" })).status, 400);
  assert.equal((await send("/api/v1/code/sessions", { title: "Plain" })).body.data?.keySource, "CREDITS");

  const made = await send("/api/v1/code/sessions", own);
  assert.deepEqual([made.status, made.body.data?.keySource], [201, "OWN_KEY"]);
  const id = made.body.data?.id ?? "";
  const stream = `/api/v1/code/sessions/${id}/messages/stream`;
  // The session keeps the source, so a model of credits only is refused until the user chooses credits.
  assert.equal((await send(stream, { text: "go", model: "deepseek/deepseek-v4.1-flash-1017" })).body.error?.code, "MODEL_NOT_ALLOWED");
  assert.equal((await send(stream, { text: "go" })).status, 200);
  assert.equal(runner.seen.at(-1)?.ownKey, true);
  assert.equal((await send(stream, { text: "go", keySource: "CREDITS" })).status, 200);
  assert.equal(runner.seen.at(-1)?.ownKey, false);
  assert.equal((await store.getSession(id))?.keySource, "CREDITS");
  // A session core opens for the Bot always runs on credits.
  const bot = await send("/internal/code/sessions", { ...own, userId: USER }, { audience: "internal" });
  assert.equal(bot.body.data?.keySource, "CREDITS");
});

test("core ends a running turn whose key was deleted; the app cannot", async () => {
  const store = new MemoryStore();
  const ends: Array<string> = [];
  const stopped = new AbortController();
  const running = new Promise<void>((resolve) => { stopped.signal.addEventListener("abort", () => { resolve(); }); });
  const runtime = new SessionRuntime(store, {
    run: async () => { await running; return "completed"; },
    endOwnRun: (code) => { ends.push(code); stopped.abort(); },
  }, () => NOW, tools);
  const deps: CodeDeps = {
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
    termsOf: async () => "1.4", transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null,
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const made = await handle(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "x", text: "go" })), env, deps);
  const { data: session } = await read<{ data: { id: string } }>(made);
  const path = `/internal/code/sessions/${session.id}/end`;
  const send = async (extra: Parameters<typeof signedRequest>[3], code = "CODE_KEY_DELETED") =>
    (await handle(await signedRequest("POST", path, JSON.stringify({ code }), extra), env, deps)).status;
  assert.equal(await send({}), 401);
  assert.equal(await send({ audience: "internal" }, "RUN_FAILED"), 400);
  assert.equal(await send({ audience: "internal", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }), 404);
  assert.deepEqual(ends, []);
  assert.equal(await send({ audience: "internal" }), 202);
  assert.deepEqual(ends, ["CODE_KEY_DELETED"]);
});

test("a user terms 1.4 do not apply to gets the answers of Code switched off, and can still stop a run", async () => {
  const { store, runner } = app();
  const runtime = new SessionRuntime(store, runner, () => NOW, tools);
  const deps: CodeDeps = {
    store, host: localHost(runtime), now: () => NOW, nowMs: () => NOW.getTime(), nonces: new MemoryNonceStore(),
    transferOf: async () => ({ agreed: true, needs: null }), keyStateOf: async () => null, termsOf: async () => "1.3",
  };
  const env: CodeEnv = { CODE_HMAC_SECRET: SECRET, CODE_ENABLED: "true" };
  const code = async (method: string, path: string, body: string, extra: Parameters<typeof signedRequest>[3] = {}): Promise<string | undefined> => {
    const res = await handle(await signedRequest(method, path, body, extra), env, deps);
    return (await read<{ error?: { code: string } }>(res)).error?.code;
  };
  const id = "00000000-0000-4000-8000-0000000000c1";
  assert.equal(await code("POST", "/api/v1/code/sessions", "{}"), "CODE_UNAVAILABLE");
  assert.equal(await code("GET", "/api/v1/code/sessions", ""), undefined);
  assert.notEqual(await code("POST", `/api/v1/code/sessions/${id}/stream/cancel`, ""), "CODE_UNAVAILABLE");
  assert.notEqual(await code("POST", `/internal/code/sessions/${id}/end`, JSON.stringify({ code: "CODE_KEY_DELETED" }), { audience: "internal" }), "CODE_UNAVAILABLE");
});

test("a repository name that is not owner/name is refused, and no session is made", async () => {
  const api = app();
  for (const repoFullName of ["push", "push/app/extra", "pu sh/app", "push/a?b", "/app", 7]) {
    const res = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Bad", repoFullName })));
    assert.equal(res.status, 400, String(repoFullName));
    assert.equal((await read<{ error: { code: string } }>(res)).error.code, "VALIDATION_ERROR");
  }
  const listed = await api.call(await signedRequest("GET", "/api/v1/code/sessions", ""));
  assert.deepEqual((await read<{ data: Array<unknown> }>(listed)).data, []);
});

test("a path that does not exist, or a session id that is no UUID, is a 404", async () => {
  const api = app();
  const id = crypto.randomUUID();
  const paths: Array<[string, string]> = [
    ["GET", "/api/v1/code/nothing"],
    ["GET", `/api/v1/code/sessions/${id}/publish/approve`],
    ["GET", "/api/v1/code/sessions/not-an-id/stream/active"],
    ["POST", "/api/v1/code/sessions/not-an-id/stream/cancel"],
  ];
  for (const [method, path] of paths) {
    const res = await api.call(await signedRequest(method, path, ""));
    assert.equal(res.status, 404, path);
    assert.equal((await read<{ error: { code: string } }>(res)).error.code, "NOT_FOUND", path);
  }
});

test("the active stream is read as the signed user: another person gets 404 and nothing of the run", async (t) => {
  let finish = noop;
  const runner = new MockRunner();
  runner.run = async () => new Promise((resolve) => { finish = () => resolve("completed"); });
  t.after(() => finish());
  const api = app(runner);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Mine", text: "my private task" })));
  const { data } = await read<{ data: { id: string } }>(created);
  const path = `/api/v1/code/sessions/${data.id}/stream/active`;
  const own = await api.call(await signedRequest("GET", path, ""));
  assert.equal(own.status, 200);
  await own.body?.cancel();
  const other = await api.call(await signedRequest("GET", path, "", { userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }));
  assert.equal(other.status, 404);
  const body = await text(other);
  assert.match(body, /NOT_FOUND/);
  assert.doesNotMatch(body, /private task/);
});

test("a body that is not a JSON object is a 400, and no session is made", async () => {
  const api = app();
  for (const raw of ["{not json", "[1]"]) {
    const res = await api.call(await signedRequest("POST", "/api/v1/code/sessions", raw));
    assert.equal(res.status, 400, raw);
    assert.equal((await read<{ error: { code: string } }>(res)).error.code, "VALIDATION_ERROR");
  }
  const listed = await api.call(await signedRequest("GET", "/api/v1/code/sessions", ""));
  assert.deepEqual((await read<{ data: Array<unknown> }>(listed)).data, []);
});

test("a zero character and half an emoji are cleaned after the signature is checked", async () => {
  const mock = new MockRunner();
  const api = app(mock);
  const created = await api.call(await signedRequest("POST", "/api/v1/code/sessions", JSON.stringify({ title: "Odd\0" })));
  const made = (await read<{ data: { id: string; title: string } }>(created)).data;
  assert.equal(made.title, "Odd");
  await text(await api.call(await signedRequest("POST", `/api/v1/code/sessions/${made.id}/messages/stream`, JSON.stringify({ text: "a\0b \ud83d 😀" }))));
  assert.equal(mock.seen[0]?.prompt, "ab \ufffd 😀");
});
