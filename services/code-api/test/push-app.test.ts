import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { buildCoreCall, callPushAppTool, signCoreRequest } from "../src/push-app.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = Date.parse("2026-12-12T00:00:00.000Z");

test("a tool call is signed as the session user and only catalogued tools are sent", async () => {
  const seen: Array<Request> = [];
  const result = await callPushAppTool({
    secret: "internal-secret",
    origin: "https://gateway.example",
    nowMs: NOW,
    userId: USER,
    fetchImpl: async (input, init) => {
      seen.push(new Request(input, init));
      return new Response(JSON.stringify({ data: { displayName: "Ada" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  }, "get_my_profile", {});

  assert.deepEqual(result, { displayName: "Ada" });
  assert.equal(seen.length, 1);
  const request = seen[0];
  if (!request) {throw new Error("missing request");}
  assert.equal(request.headers.get("x-push-act-as"), USER);
  assert.equal(request.headers.get("x-push-internal-secret"), null);
  assert.equal(new URL(request.url).pathname, "/api/v1/me/profile");
  const ts = String(Math.floor(NOW / 1000));
  const signed = await signCoreRequest("internal-secret", ts, "GET", "/api/v1/me/profile", "", USER, "", "", "", new Uint8Array());
  assert.equal(request.headers.get("x-push-internal-sig"), signed.signature);
  const message = [ts, "GET", "/api/v1/me/profile", "", USER, "", "", "", signed.bodySha256].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("internal-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(signed.signature, hex);

  await assert.rejects(
    () => callPushAppTool({
      secret: "internal-secret",
      origin: "https://gateway.example",
      nowMs: NOW,
      userId: USER,
      fetchImpl: async () => { throw new Error("must not be called"); },
    }, "drop_database", {}),
    (error: { status?: number }) => error.status === 404,
  );
});

test("path arguments must be uuids", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const call = buildCoreCall("get_posting", { posting_id: id }, "idem");
  assert.equal(call.path, `/api/v1/postings/${id}`);
  assert.throws(() => buildCoreCall("get_posting", { posting_id: "../admin" }, "idem"));
});

test("a private core binding sends the shared secret and a public origin does not", async () => {
  let secretHeader: string | null = null;
  await callPushAppTool({
    secret: "internal-secret",
    nowMs: NOW,
    userId: USER,
    binding: {
      fetch: async (request) => {
        secretHeader = request.headers.get("x-push-internal-secret");
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  }, "list_posts", {});
  assert.equal(secretHeader, "internal-secret");
});

const APPROVAL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const COMPANY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const POSTING = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

test("a write is not sent unless the runner passes an approval id", async () => {
  let calls = 0;
  const caller = {
    secret: "internal-secret",
    origin: "https://gateway.example",
    nowMs: NOW,
    userId: USER,
    fetchImpl: async () => {
      calls += 1;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  await assert.rejects(
    () => callPushAppTool(caller, "follow_user", { user_id: USER }),
    (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "APPROVAL_REQUIRED",
  );
  await assert.rejects(
    () => callPushAppTool(caller, "bookmark_posting", { posting_id: POSTING }),
    (error: unknown) => error instanceof HttpError && error.code === "APPROVAL_REQUIRED",
  );
  assert.equal(calls, 0);
});

test("an approved write repeats a stable key and sends approval and company", async () => {
  const seen: Array<Request> = [];
  const caller = {
    secret: "internal-secret",
    origin: "https://gateway.example",
    nowMs: NOW,
    userId: USER,
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response(JSON.stringify({ data: { ok: true } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const args = { user_id: USER };
  const context = { approvalId: APPROVAL, companyId: COMPANY };
  await callPushAppTool(caller, "follow_user", args, context);
  await callPushAppTool(caller, "follow_user", args, context);
  assert.equal(seen.length, 2);
  const first = seen[0];
  const second = seen[1];
  if (!first || !second) {throw new Error("missing request");}
  assert.equal(first.headers.get("x-push-approval"), APPROVAL);
  assert.equal(first.headers.get("x-push-company"), COMPANY);
  const key = first.headers.get("idempotency-key");
  assert.equal(key, second.headers.get("idempotency-key"));
  assert.match(key ?? "", /^[0-9a-f]{64}$/);
  const body = new TextEncoder().encode(await first.clone().text());
  const ts = String(Math.floor(NOW / 1000));
  const signed = await signCoreRequest(
    "internal-secret", ts, "POST", `/api/v1/users/${USER}/follow`, "", USER, COMPANY, APPROVAL, key ?? "", body,
  );
  assert.equal(first.headers.get("x-push-internal-sig"), signed.signature);
});

test("apply forwards the attachment ids as the body core binds", () => {
  const document = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const source = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const call = buildCoreCall(
    "apply_to_posting",
    { posting_id: POSTING, documentIds: [document], sourceIds: [source] },
    "idem",
  );
  assert.equal(call.path, `/api/v1/postings/${POSTING}/apply`);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(call.body)), {
    documentIds: [document],
    sourceIds: [source],
  });
});
