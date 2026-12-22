import assert from "node:assert/strict";
import { test } from "node:test";

import { messageLang, resolveLang } from "../src/reply-lang.ts";

test("the message language rule matches the AI service", () => {
  const cases: Array<[string, "en" | "ko" | null]> = [
    ["Plan a small project that shows Customer support chatbot side project", "en"],
    ["Apply to 토스 frontend role", "en"],
    ["Frontend Engineer React 써줘", "ko"],
    ["이력서 써줘", "ko"],
    ["https://example.com/jobs/1", null],
    ["Kakao", null],
    ["👍", null],
  ];
  for (const [text, lang] of cases) {
    assert.equal(messageLang(text), lang, text);
  }
});

test("a text with no language of its own uses the request locale", () => {
  assert.equal(resolveLang("👍", "en"), "en");
  assert.equal(resolveLang("👍", "ko"), "ko");
  assert.equal(resolveLang("", "en"), "en");
  assert.equal(resolveLang("", "ko"), "ko");
  assert.equal(resolveLang("", undefined), "ko");
});