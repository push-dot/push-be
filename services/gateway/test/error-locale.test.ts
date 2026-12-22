import assert from "node:assert/strict";
import { test } from "node:test";

import errorCodes from "../../../packages/contracts/error-codes.json" with { type: "json" };
import { handle } from "../src/handler.ts";
import type { Deps, FrontEnv } from "../src/types.ts";
import { errorResponse, langOf, localizeError } from "../src/http.ts";

const CODES: Record<string, { ko: string; en: string }> = errorCodes;

function assertBody<T>(_value: unknown): asserts _value is T { /* the test's own assertions check the shape it reads */ }
const readJson = async <T>(res: Response): Promise<T> => {
  const body: unknown = await res.json();
  assertBody<T>(body);
  return body;
};

test("langOf picks English only when the request or the user locale asks for it", () => {
  assert.equal(langOf("en-US,en;q=0.9", "ko"), "en");
  assert.equal(langOf("ko-KR", "en"), "ko");
  assert.equal(langOf(null, "en"), "en");
  assert.equal(langOf(null, "ko"), "ko");
  assert.equal(langOf("fr-FR", null), "ko");
  assert.equal(langOf(null, null), "ko");
});

test("localizeError gives English user messages and leaves Korean and success responses alone", async () => {
  const original = errorResponse(404, "NOT_FOUND", "resource not found", "rid", { field: "id" });
  const english = await localizeError(original, "en");
  assert.equal(english.status, 404);
  const body = await readJson<{
    error: { code: string; message: string; userMessage: string; requestId: string; details: unknown };
  }>(english);
  assert.equal(body.error.userMessage, CODES.NOT_FOUND.en);
  assert.deepEqual(
    {
      code: body.error.code,
      message: body.error.message,
      requestId: body.error.requestId,
      details: body.error.details,
    },
    { code: "NOT_FOUND", message: "resource not found", requestId: "rid", details: { field: "id" } },
  );
  assert.equal(await localizeError(original, "ko"), original);
  const ok = new Response(JSON.stringify({ data: { ok: true } }), {
    status: 200, headers: { "content-type": "application/json" },
  });
  assert.equal(await localizeError(ok, "en"), ok);
});

test("a reason with its own sentence is told in both languages, whoever wrote the body", async () => {
  const body = { error: { code: "INSUFFICIENT_CREDITS", message: "m", userMessage: "old", requestId: "r", details: { reason: "RUNNING_TURNS" } } };
  const said = async (lang: "ko" | "en", details: unknown) => {
    const response = await localizeError(Response.json({ error: { ...body.error, details } }, { status: 402 }), lang);
    const read: { error: { userMessage: string } } = await response.json();
    return read.error.userMessage;
  };

  assert.equal(await said("ko", { reason: "RUNNING_TURNS" }), "다른 답변이 끝나면 다시 보내 주세요.");
  assert.equal(await said("en", { reason: "RUNNING_TURNS" }), "Please send it again when your other answers are done.");
  assert.equal(await said("ko", { reason: "BALANCE" }), "old");
  assert.match(await said("en", { reason: "BALANCE" }), /1st of next month/);
});

test("localizeError gives the Notion reconnect message in both languages", async () => {
  const original = errorResponse(409, "NOTION_RECONNECT_REQUIRED", "notion connection was revoked or expired", "rid");
  const korean = await readJson<{ error: { userMessage: string } }>(original.clone());
  assert.equal(korean.error.userMessage, CODES.NOTION_RECONNECT_REQUIRED.ko);
  const english = await localizeError(original, "en");
  const body = await readJson<{ error: { userMessage: string } }>(english);
  assert.equal(body.error.userMessage, CODES.NOTION_RECONNECT_REQUIRED.en);
});

test("handle localizes the gateway's own errors from Accept-Language", async () => {
  const env = { APP_ENV: "production" } as FrontEnv;
  const deps = { query: async () => [] } as Deps;
  const path = "/api/v1/conversations/not-a-uuid";
  const english = await handle(new Request(`https://push-be.example${path}`, {
    headers: { "accept-language": "en-US" },
  }), env, deps);
  assert.equal(english.status, 400);
  const enBody = await readJson<{ error: { code: string; userMessage: string } }>(english);
  assert.equal(enBody.error.code, "VALIDATION_ERROR");
  assert.equal(enBody.error.userMessage, CODES.VALIDATION_ERROR.en);
  const korean = await handle(new Request(`https://push-be.example${path}`), env, deps);
  const koBody = await readJson<{ error: { userMessage: string } }>(korean);
  assert.equal(koBody.error.userMessage, CODES.VALIDATION_ERROR.ko);
});

test("every error code has an English user message", () => {
  for (const [code, entry] of Object.entries(CODES)) {
    assert.equal(typeof entry.en, "string", code);
    assert.notEqual(entry.en.trim(), "", code);
  }
});