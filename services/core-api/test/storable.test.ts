import assert from "node:assert/strict";
import { test } from "node:test";

import { storableJson, storableUrl } from "../../../packages/contracts/src/storable.ts";

test("a JSON text without either comes back byte for byte", () => {
  for (const raw of [String.raw`{ "a":1.0, "b":"\ud83d\ude00\n" }`, String.raw`{"a":"\\u0000"}`, String.raw`not json \u0000`]) {
    assert.equal(storableJson(raw), raw);
  }
});

test("keys and nested values are cleaned, what is compared or signed is not", () => {
  const raw = JSON.stringify({ "t\0": ["x\0", { y: "\udc00" }], password: "p\0", code: "1\0", idToken: "j\0" });
  assert.deepEqual(JSON.parse(storableJson(raw)), { t: ["x", { y: "\ufffd" }], password: "p\0", code: "1\0", idToken: "j\0" });
});

test("query values are cleaned", () => {
  const url = storableUrl(new URL("https://x.example/p?q=a%00b&state=s%00&n=1"));
  assert.deepEqual([...url.searchParams], [["q", "ab"], ["state", "s\0"], ["n", "1"]]);
});
