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

// The same table as services/ai/tests/test_reply_language.py.
test("a wish for the reply language wins", () => {
  const filler = "we build payment screens and more. ".repeat(20);
  const cases: Array<[string, "en" | "ko"]> = [
    ["Add a task: fix my resume, due tomorrow. Reply in Korean.", "ko"],
    ["할 일 추가해 줘. 영어로 답해 줘.", "en"],
    ["answer in Korean", "ko"],
    ["Respond in Korean", "ko"],
    ["write back in Korean", "ko"],
    ["speak in Korean", "ko"],
    ["talk in Korean", "ko"],
    ["explain in Korean", "ko"],
    ["explain to me in Korean", "ko"],
    ["explain this in Korean", "ko"],
    ["Explain it in Korean", "ko"],
    ["What should I do first? In Korean, please.", "ko"],
    ["What should I do first? Korean please", "ko"],
    ["이번 주에 뭐 해? English, please!", "en"],
    ["한국어로 답해 줘", "ko"],
    ["한글로 설명해 줘", "ko"],
    ["영어로 대답해", "en"],
    ["영어로 말해 줘", "en"],
    ["영어로 말씀해 주세요", "en"],
    ["영어로 알려 줘", "en"],
    ["영어로 얘기해", "en"],
    ["영어로 이야기해 줘", "en"],
    ["영어로 응답해", "en"],
    ["Reply in English. 아니다, 한국어로 답해 줘.", "ko"],
    ["한국어로 답해 줘. Actually, reply in English.", "en"],
    ["영어로 말고 한국어로 답해 줘", "ko"],
    ["영어로 답하지 말고 한국어로 답해 줘", "ko"],
    ["Write my resume in English", "en"],
    ["Write my resume in Korean", "en"],
    ["Write my resume in Korean, please.", "en"],
    ["translate this into Korean", "en"],
    ["translate this into Korean, please", "en"],
    ["영어로 이력서 써 줘", "ko"],
    ["자소서를 영어로 바꿔 줘", "ko"],
    ["I speak Korean", "en"],
    ["영어로 면접을 봐요", "ko"],
    ["영어로 답장 써 줘", "ko"],
    ["영어로 설명서 만들어 줘", "ko"],
    ["영어로 된 공고 알려 줘", "ko"],
    ["don't reply in English", "en"],
    ["Don't reply in Korean.", "en"],
    ["영어로 답하지 마", "ko"],
    ["Reply in Korean. " + filler, "ko"],
    [filler + "Reply in Korean.", "ko"],
    [filler + "Reply in Korean. " + filler, "en"],
  ];
  for (const [text, lang] of cases) {
    assert.equal(messageLang(text), lang, text);
  }
});
