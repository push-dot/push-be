import assert from "node:assert/strict";
import { test } from "node:test";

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
