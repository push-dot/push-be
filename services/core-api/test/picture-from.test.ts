import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { PICTURE_READER_LEAD_MS, pictureReaderDue, pictureReaderOn } from "../../code-api/src/picture-from.ts";

type Case = { name: string; from: string; now: string; expected: boolean };

// The AI service reads the same file (services/ai/tests/test_picture_from.py).
const cases: Array<Case> = JSON.parse(readFileSync(new URL("../../../db/tests/picture-reader-from-cases.json", import.meta.url), "utf8"));

for (const item of cases) {
  test(`picture reader from: ${item.name}`, () => {
    assert.equal(pictureReaderOn(item.from, new Date(item.now)), item.expected);
  });
}

test("unset is the same as empty", () => {
  const now = new Date("2027-06-02T00:00:00+09:00");
  assert.equal(pictureReaderOn(undefined, now), pictureReaderOn("", now));
});

test("the store gate opens one minute early and the entrance does not", () => {
  const start = Date.parse("2027-06-02T00:00:00+09:00");
  const early = new Date(start - PICTURE_READER_LEAD_MS);
  const before = new Date(start - PICTURE_READER_LEAD_MS - 1);
  assert.equal(pictureReaderDue("2027-06-02", early), true);
  assert.equal(pictureReaderOn("2027-06-02", early), false);
  assert.equal(pictureReaderDue("2027-06-02", before), false);
  const skew = new Date("2027-06-01T23:59:55+09:00");
  assert.equal(pictureReaderDue("2027-06-02", skew), true);
  assert.equal(pictureReaderOn("2027-06-02", skew), false);
  assert.equal(pictureReaderOn("2027-06-02", new Date("2027-06-02T00:00:05+09:00")), true);
});
