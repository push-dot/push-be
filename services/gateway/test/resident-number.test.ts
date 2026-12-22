import assert from "node:assert/strict";
import { test } from "node:test";

import { maskResidentNumbersInBody } from "../src/middleware/resident-number.ts";

const sent = async (path: string, body: string, headers: Record<string, string> = {}): Promise<string> => {
  const request = new Request("https://api.example" + path, {
    method: "POST", body, headers: { "content-type": "application/json; charset=utf-8", authorization: "Bearer t", ...headers },
  });
  const out = await maskResidentNumbersInBody(request, path);
  assert.equal(out.headers.get("authorization"), "Bearer t");
  return out.text();
};

const BODY = JSON.stringify({ text: "내 번호는 900101-1234567" });
const MASKED = JSON.stringify({ text: "내 번호는 900101-1******" });

test("chat, Code, core and AI service bodies leave the gateway masked", async () => {
  for (const path of ["/api/v1/bots/b/messages/stream", "/api/v1/conversations/c/messages", "/api/v1/code/sessions", "/api/v1/career-evidence", "/api/v1/jobs/j/analyze"]) {
    assert.equal(await sent(path, BODY), MASKED, path);
  }
});

test("passwords, vault values, signed webhooks and signed worker calls go on as they are", async () => {
  for (const path of ["/api/v1/auth/email/login", "/api/v1/vault/secrets", "/api/v1/webhooks/github", "/api/v1/billing/webhook", "/api/v1/billing/webhook/app-store", "/api/v1/internal/ingest"]) {
    assert.equal(await sent(path, BODY), BODY, path);
  }
  assert.equal(await sent("/api/v1/documents", BODY, { "x-push-body-sha256": "0" }), BODY);
  assert.equal(await sent("/api/v1/sources", BODY, { "content-type": "application/pdf" }), BODY);
});

test("a body without such a number keeps its bytes", async () => {
  const raw = `{ "phone": "010-1234-5678",  "n": 1.0 }`;
  assert.equal(await sent("/api/v1/me/profile", raw), raw);
});
