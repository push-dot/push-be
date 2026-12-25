import assert from "node:assert/strict";
import { test } from "node:test";

import { aheadText, waitingText } from "../src/reply-lang.ts";

test("the lines of a queued job are said in the language they are asked for", () => {
  assert.deepEqual([waitingText("en"), aheadText("en", 2)], ["Waiting", "2 ahead of you"]);
  assert.deepEqual([waitingText("ko"), aheadText("ko", 2)], ["대기 중", "앞에 2개 대기"]);
});
