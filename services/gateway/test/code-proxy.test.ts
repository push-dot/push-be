import assert from "node:assert/strict";
import { test } from "node:test";

import { verifyCodeRequest } from "../../code-api/src/hmac.ts";
import { signedRequest } from "../../code-api/test/sign.ts";
import { handle, resetLimits } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/handler.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = new Date("2026-12-12T00:00:00.000Z");
const SECRET = "code-test-secret";

function userRow(plan: string) {
  return {
    id: USER,
    display_name: "Ada",
    locale: "ko",
    created_at: "2026-01-02T03:04:05.000000Z",
    is_employer: false,
    email: "ada@example.com",
    provider: "dev",
    plan,
    company_id: null,
    company_role: null,
  };
}

function harness(plan: string) {
  const seen: Array<Request> = [];
  const env: FrontEnv = {
    APP_ENV: "development",
    DEV_AUTH_TOKEN: "dev-token",
    DEV_USER_ID: USER,
    CODE_HMAC_SECRET: SECRET,
    CODE: {
      fetch: async (request) => {
        seen.push(request);
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  };
  const deps: Deps = {
    query: async (sql) => {
      if (sql.includes("rate_limits")) {return [{ hits: 1 }];}
      if (sql.includes("FROM users")) {return [userRow(plan)];}
      return [];
    },
    now: () => NOW,
    sleep: async () => {},
  };
  return { env, deps, seen };
}

test("FREE is refused before the code worker is called", async () => {
  resetLimits();
  const { env, deps, seen } = harness("FREE");
  const res = await handle(new Request("https://push-be.example/api/v1/code/sessions", {
    headers: { authorization: "Bearer dev-token" },
  }), env, deps);
  assert.equal(res.status, 403);
  const body: { error: { code: string; details: { requiredPlan: string } } } = await res.json();
  assert.equal(body.error.code, "PLAN_REQUIRED");
  assert.equal(body.error.details.requiredPlan, "PRO");
  assert.equal(seen.length, 0);
});

test("PRO is signed and forwarded, and a client act-as header is replaced", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  const res = await handle(new Request("https://push-be.example/api/v1/code/plugins/pstack/install", {
    method: "POST",
    headers: {
      authorization: "Bearer dev-token",
      "content-type": "application/json",
      "x-push-act-as": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "idempotency-key": "install-1",
    },
    body: "{}",
  }), env, deps);
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("missing forward");}
  assert.equal(forwarded.headers.get("x-push-act-as"), USER);
  assert.equal(forwarded.headers.get("authorization"), null);
  assert.equal(new URL(forwarded.url).pathname, "/api/v1/code/plugins/pstack/install");
  const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
  assert.ok(!(verified instanceof Response));
});

test("ULTRA can list sessions and an unknown code path stays 404", async () => {
  resetLimits();
  const { env, deps, seen } = harness("ULTRA");
  const res = await handle(new Request("https://push-be.example/api/v1/code/sessions", {
    headers: { authorization: "Bearer dev-token" },
  }), env, deps);
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("missing forward");}
  const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
  assert.ok(!(verified instanceof Response));
  if (!(verified instanceof Response)) {assert.equal(verified.plan, "ULTRA");}
  resetLimits();
  const missing = await handle(new Request("https://push-be.example/api/v1/code/nope", {
    headers: { authorization: "Bearer dev-token" },
  }), env, deps);
  assert.equal(missing.status, 404);
});

test("internal bot code session is verified and re-signed for the code worker", async () => {
  resetLimits();
  const seen: Array<Request> = [];
  const env: FrontEnv = {
    CODE_HMAC_SECRET: SECRET,
    CODE: {
      fetch: async (request) => {
        seen.push(request);
        return new Response(JSON.stringify({ data: { id: USER, status: "idle", title: "Code", path: `/code/${USER}`, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    },
  };
  const body = JSON.stringify({ userId: USER, botId: USER, title: "Code", conversationId: USER });
  const req = await signedRequest("POST", "/api/v1/internal/code/sessions", body, { audience: "internal", key: "bot-turn:1" });
  const gatewayReq = new Request("https://push-be.example/api/v1/internal/code/sessions", {
    method: "POST",
    headers: req.headers,
    body,
  });
  const res = await handle(gatewayReq, env, { query: async () => [], now: () => NOW, sleep: async () => {} });
  assert.equal(res.status, 201);
  assert.equal(seen.length, 1);
  const worker = seen[0];
  if (!worker) {throw new Error("missing worker forward");}
  assert.equal(new URL(worker.url).pathname, "/internal/code/sessions");
  const verified = await verifyCodeRequest(worker, SECRET, NOW.getTime());
  assert.ok(!(verified instanceof Response));
});

test("internal code session binding ignores CODE_ORIGIN pathname on the worker", async () => {
  resetLimits();
  const seen: Array<Request> = [];
  const env: FrontEnv = {
    CODE_HMAC_SECRET: SECRET,
    CODE_ORIGIN: "https://push-be.example/api/v1",
    CODE: {
      fetch: async (request) => {
        seen.push(request);
        return new Response(JSON.stringify({ data: { id: USER, status: "idle", title: "Code", path: `/code/${USER}`, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    },
  };
  const body = JSON.stringify({ userId: USER, botId: USER, title: "Code", conversationId: USER });
  const req = await signedRequest("POST", "/api/v1/internal/code/sessions", body, { audience: "internal", key: "bot-turn:2" });
  const gatewayReq = new Request("https://push-be.example/api/v1/internal/code/sessions", {
    method: "POST",
    headers: req.headers,
    body,
  });
  const res = await handle(gatewayReq, env, { query: async () => [], now: () => NOW, sleep: async () => {} });
  assert.equal(res.status, 201);
  assert.equal(seen.length, 1);
  const worker = seen[0];
  if (!worker) {throw new Error("missing worker forward");}
  assert.equal(new URL(worker.url).pathname, "/internal/code/sessions");
});

test("a binary upload is signed as its exact bytes, and only the attachments path takes more than 1 MiB", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  const bytes = new Uint8Array(2 << 20);
  for (let i = 0; i < bytes.length; i += 1) {bytes[i] = i % 251;}
  const form = new FormData();
  form.set("file", new File([bytes], "shot.png", { type: "image/png" }));
  const upload = new Request("https://push-be.example/api/v1/code/attachments", {
    method: "POST", headers: { authorization: "Bearer dev-token" }, body: form,
  });
  const sent = new Uint8Array(await upload.clone().arrayBuffer());
  const res = await handle(upload, env, deps);
  assert.equal(res.status, 200);
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("missing forward");}
  assert.match(forwarded.headers.get("content-type") ?? "", /^multipart\/form-data; boundary=/);
  const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
  if (verified instanceof Response) {throw new Error(`not verified: ${verified.status}`);}
  assert.deepEqual(verified.bodyBytes, sent);

  const large = await handle(new Request("https://push-be.example/api/v1/code/sessions", {
    method: "POST",
    headers: { authorization: "Bearer dev-token", "content-type": "application/json" },
    body: JSON.stringify({ title: "x".repeat(2 << 20) }),
  }), env, deps);
  assert.equal(large.status, 413);
  assert.equal(seen.length, 1);
});

test("publish read, approve and discard reach the code worker; approve keeps its Idempotency-Key in the signature", async () => {
  const session = "0f3c2a1b-1111-4222-8333-444455556666";
  const cases: Array<[string, string, number]> = [
    ["GET", `/api/v1/code/sessions/${session}/publish`, 1],
    ["POST", `/api/v1/code/sessions/${session}/publish/approve`, 1],
    ["POST", `/api/v1/code/sessions/${session}/publish/discard`, 1],
    ["POST", `/api/v1/code/sessions/${session}/publish`, 0],
    ["GET", `/api/v1/code/sessions/${session}/publish/approve`, 0],
  ];
  for (const [method, path, forwards] of cases) {
    resetLimits();
    const { env, deps, seen } = harness("PRO");
    const headers = { authorization: "Bearer dev-token", "content-type": "application/json", "idempotency-key": "approve-1" };
    await handle(new Request(`https://push-be.example${path}`, { method, headers, body: method === "POST" ? "{}" : undefined }), env, deps);
    assert.equal(seen.length, forwards, `${method} ${path}`);
    const forwarded = seen[0];
    if (forwarded && path.endsWith("/approve")) {
      const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
      assert.ok(!(verified instanceof Response));
      if (!(verified instanceof Response)) {assert.equal(verified.idempotencyKey, "approve-1");}
    }
  }
});

test("POST /api/v1/code/sessions/<id>/viewing is denied like any unknown path", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  const session = "5f0b1c3d-0000-4000-8000-000000000004";
  const res = await handle(new Request(`https://push-be.example/api/v1/code/sessions/${session}/viewing`, {
    method: "POST", headers: { authorization: "Bearer dev-token" },
  }), env, deps);
  assert.equal(res.status, 404);
  assert.equal(seen.length, 0);
});

test("action list, approve and discard reach the code worker; approve keeps its Idempotency-Key and the status filter is signed", async () => {
  const session = "0f3c2a1b-1111-4222-8333-444455556666";
  const action = "9b2f1c3d-0000-4000-8000-000000000003";
  const cases: Array<[string, string, number]> = [
    ["GET", `/api/v1/code/sessions/${session}/actions?status=PENDING`, 1],
    ["POST", `/api/v1/code/sessions/${session}/actions/${action}/approve`, 1],
    ["POST", `/api/v1/code/sessions/${session}/actions/${action}/discard`, 1],
    ["POST", `/api/v1/code/sessions/${session}/actions`, 0],
    ["GET", `/api/v1/code/sessions/${session}/actions/${action}`, 0],
    ["GET", `/api/v1/code/sessions/${session}/actions/${action}/approve`, 0],
    ["POST", `/api/v1/code/sessions/${session}/actions/${action}/merge`, 0],
  ];
  for (const [method, path, forwards] of cases) {
    resetLimits();
    const { env, deps, seen } = harness("PRO");
    const headers = { authorization: "Bearer dev-token", "content-type": "application/json", "idempotency-key": "approve-1" };
    await handle(new Request(`https://push-be.example${path}`, { method, headers, body: method === "POST" ? "{}" : undefined }), env, deps);
    assert.equal(seen.length, forwards, `${method} ${path}`);
    const forwarded = seen[0];
    if (!forwarded) {continue;}
    const verified = await verifyCodeRequest(forwarded, SECRET, NOW.getTime());
    assert.ok(!(verified instanceof Response));
    if (verified instanceof Response) {continue;}
    if (path.endsWith("/approve")) {assert.equal(verified.idempotencyKey, "approve-1");}
    if (method === "GET") {assert.equal(new URL(forwarded.url).search, "?status=PENDING");}
  }
});

test("a client that hangs up aborts the request to the code worker", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  const client = new AbortController();
  await handle(new Request("https://push-be.example/api/v1/code/sessions", {
    headers: { authorization: "Bearer dev-token" },
    signal: client.signal,
  }), env, deps);
  const forwarded = seen[0];
  if (!forwarded) {throw new Error("missing forward");}
  assert.equal(forwarded.signal.aborted, false);
  client.abort();
  assert.equal(forwarded.signal.aborted, true);
});

const codeOfBody = async (res: Response): Promise<string> => {
  const body: { error: { code: string } } = await res.json();
  return body.error.code;
};

const internalRequest = async (audience: "user" | "internal"): Promise<Request> => {
  const body = JSON.stringify({ userId: USER, title: "Code" });
  const signed = await signedRequest("POST", "/api/v1/internal/code/sessions", body, { audience, key: "bot-turn:9" });
  return new Request("https://push-be.example/api/v1/internal/code/sessions", { method: "POST", headers: signed.headers, body });
};

const publicRequest = (): Request => new Request("https://push-be.example/api/v1/code/sessions", {
  method: "POST", headers: { authorization: "Bearer dev-token", "content-type": "application/json" }, body: "{}",
});

test("the internal Code route answers only a caller signed as internal", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  const res = await handle(await internalRequest("user"), env, deps);
  assert.equal(res.status, 401);
  assert.equal(await codeOfBody(res), "UNAUTHENTICATED");
  assert.equal(seen.length, 0);
});

test("a Code origin without https, or no code api at all, sends nothing", async () => {
  for (const request of [() => internalRequest("internal"), async () => publicRequest()]) {
    resetLimits();
    const plain = harness("PRO");
    const refused = await handle(await request(), { ...plain.env, CODE_ORIGIN: "http://code.example" }, plain.deps);
    assert.equal(refused.status, 500);
    assert.equal(await codeOfBody(refused), "INTERNAL");
    assert.equal(plain.seen.length, 0);

    resetLimits();
    const off = harness("PRO");
    const missing = await handle(await request(), { ...off.env, CODE: undefined }, off.deps);
    assert.equal(missing.status, 500);
    assert.equal(await codeOfBody(missing), "NOT_CONFIGURED");
  }
});

test("a body announced as over the limit is a 413 and is not forwarded", async () => {
  resetLimits();
  const { env, deps, seen } = harness("PRO");
  // A multipart upload reaches the Code route with its headers as sent.
  const res = await handle(new Request("https://push-be.example/api/v1/code/attachments", {
    method: "POST", headers: { authorization: "Bearer dev-token", "content-type": "multipart/form-data; boundary=b", "content-length": String(20 << 20) }, body: "--b--",
  }), env, deps);
  assert.equal(res.status, 413);
  assert.equal(await codeOfBody(res), "PAYLOAD_TOO_LARGE");
  assert.equal(seen.length, 0);
});

test("the caller gets the Code worker's refusal, an empty 204, or an error when it does not answer", async () => {
  const cases: Array<[() => Promise<Request>, number, string]> = [
    [() => internalRequest("internal"), 503, "TEMPORARILY_UNAVAILABLE"],
    [async () => publicRequest(), 503, "TEMPORARILY_UNAVAILABLE"],
  ];
  for (const [request, downStatus, downCode] of cases) {
    const answering = async (fetch: (request: Request) => Promise<Response>): Promise<Response> => {
      resetLimits();
      const { env, deps } = harness("PRO");
      return handle(await request(), { ...env, CODE: { fetch } }, deps);
    };
    const refused = await answering(async () => Response.json({ error: { code: "CONFLICT", message: "busy" } }, { status: 409 }));
    assert.equal(refused.status, 409);
    assert.equal(await codeOfBody(refused), "CONFLICT");
    const empty = await answering(async () => new Response(null, { status: 204 }));
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), "");
    const down = await answering(async () => { throw new Error("binding gone"); });
    assert.equal(down.status, downStatus);
    assert.equal(await codeOfBody(down), downCode);
  }
});
