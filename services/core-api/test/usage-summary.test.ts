import assert from "node:assert/strict";
import { test } from "node:test";

import { csvCell } from "../src/routes/usage.ts";

test("csvCell prefixes spreadsheet formula and control-character starts", () => {
  for (const value of ["=SUM(A1)", "+1", "-1", "@cmd", "\tcmd"]) {
    assert.equal(csvCell(value), "'" + value);
  }
  assert.ok(csvCell("\rcmd").startsWith('"\''), "a leading CR is prefixed, then quoted");
});

test("csvCell quotes commas, quotes and newlines and leaves plain cells alone", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell("a\nb"), '"a\nb"');
});