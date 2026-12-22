import assert from "node:assert/strict";
import { test } from "node:test";

import { reportAiBalance } from "../src/ai-balance.ts";

const ENV = { APP_ENV: "production", DISPATCH_ORIGIN: "https://dispatch.test/", DISPATCH_SECRET: "s", OPENROUTER_PROVISIONING_KEY: "management" };

/** What the dispatcher is told when OpenRouter answers `credits`. */
const told = async (credits: Response | Error, env: Parameters<typeof reportAiBalance>[0] = ENV): Promise<Array<string>> => {
  const sent: Array<string> = [];
  await reportAiBalance(env, async (input, init) => {
    const url = String(input);
    if (url === "https://openrouter.ai/api/v1/credits") {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer management");
      if (credits instanceof Error) {throw credits;}
      return credits;
    }
    assert.equal(url, "https://dispatch.test/internal/ai-balance");
    assert.equal(new Headers(init?.headers).get("x-push-dispatch-secret"), "s");
    sent.push(String(init?.body));
    return Response.json({ data: { ok: true } });
  });
  return sent;
};

test("core reads the balance with the management key and hands it to the dispatcher", async () => {
  // The answer of GET /api/v1/credits on 2026-12-23.
  assert.deepEqual(await told(Response.json({ data: { total_credits: 90, total_usage: 67.924981242 } })), ['{"usd":22.08}']);
});

test("a balance that cannot be read is reported as such, never as nothing", async () => {
  // A normal key got 403 on 2026-12-23.
  assert.deepEqual(await told(new Response("{}", { status: 403 })), ['{"error":"OpenRouter answered 403"}']);
  assert.deepEqual(await told(Response.json({ data: {} })), ['{"error":"OpenRouter answered without a balance"}']);
  assert.deepEqual(await told(new TypeError("network")), ['{"error":"TypeError"}']);
  assert.deepEqual(await told(new Response(), { ...ENV, OPENROUTER_PROVISIONING_KEY: "" }), ['{"error":"no management key in Core"}']);
});

test("without a dispatcher nothing is read", async () => {
  assert.deepEqual(await told(new Error("must not be asked"), { ...ENV, DISPATCH_ORIGIN: "" }), []);
});
