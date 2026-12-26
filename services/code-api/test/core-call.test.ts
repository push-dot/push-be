import assert from "node:assert/strict";
import { test } from "node:test";

import { sendCore, signCoreRequest } from "../src/core-call.ts";

const USER = "12345678-1234-5678-1234-567812345678";
const NOW = Date.parse("2026-12-12T00:00:00.000Z");
const CALL = { method: "GET", path: "/api/v1/me/profile", query: "", body: new Uint8Array(), idempotencyKey: "" };

test("a call through the public origin is signed as the session user and sends no secret", async () => {
  const seen: Array<Request> = [];
  const result = await sendCore({
    secret: "internal-secret",
    origin: "https://gateway.example",
    nowMs: NOW,
    userId: USER,
    fetchImpl: async (input, init) => {
      seen.push(new Request(input, init));
      return new Response(JSON.stringify({ data: { displayName: "Ada" } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  }, CALL);

  assert.deepEqual(result, { displayName: "Ada" });
  const request = seen[0];
  if (!request) {throw new Error("missing request");}
  assert.equal(request.headers.get("x-push-act-as"), USER);
  assert.equal(request.headers.get("x-push-internal-secret"), null);
  const ts = String(Math.floor(NOW / 1000));
  const signed = await signCoreRequest("internal-secret", ts, "GET", "/api/v1/me/profile", "", USER, "", "", "", new Uint8Array());
  assert.equal(request.headers.get("x-push-internal-sig"), signed.signature);
  const message = [ts, "GET", "/api/v1/me/profile", "", USER, "", "", "", signed.bodySha256].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("internal-secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  assert.equal(signed.signature, [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join(""));
});

test("a private core binding sends the shared secret", async () => {
  let secretHeader: string | null = null;
  await sendCore({
    secret: "internal-secret",
    nowMs: NOW,
    userId: USER,
    binding: {
      fetch: async (request) => {
        secretHeader = request.headers.get("x-push-internal-secret");
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    },
  }, CALL);
  assert.equal(secretHeader, "internal-secret");
});
