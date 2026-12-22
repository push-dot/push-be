import assert from "node:assert/strict";
import { test } from "node:test";

import vectors from "../resident-number-vectors.json" with { type: "json" };
import { maskResidentNumbers, maskResidentNumbersInJson } from "../src/resident-number.ts";

const NOW = new Date(`${vectors.today}T00:00:00Z`);

test("a registration number keeps seven digits", () => {
  for (const [text, masked] of vectors.masked) {
    assert.equal(maskResidentNumbers(text, NOW), masked);
    assert.equal(maskResidentNumbers(masked, NOW), masked);
  }
});

test("phone, account, card and order numbers, links, file names and timestamps stay", () => {
  for (const text of vectors.kept) {assert.equal(maskResidentNumbers(text, NOW), text);}
  assert.equal(maskResidentNumbers("1801011234567", new Date("2027-01-27T00:00:00Z")), "1801011234567");
});

test("every string of a JSON text is masked and nothing else changes", () => {
  assert.equal(
    maskResidentNumbersInJson(String.raw`{"a":["줄\n9001011234567",9001011234567,null],"b":{"c":true}}`),
    String.raw`{"a":["줄\n9001011******",9001011234567,null],"b":{"c":true}}`);
  for (const raw of [`{"n": 1.0, "id": "9001011234567x"}`, "900101-1234567 {", ""]) {assert.equal(maskResidentNumbersInJson(raw), raw);}
});
