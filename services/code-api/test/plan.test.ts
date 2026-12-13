import assert from "node:assert/strict";
import { test } from "node:test";

import { codePlan } from "../src/plan.ts";

test("only PRO and ULTRA open a code session", () => {
  assert.equal(codePlan("PRO"), "PRO");
  assert.equal(codePlan("ultra"), "ULTRA");
  assert.equal(codePlan(" FREE "), null);
  assert.equal(codePlan("BASIC"), null);
  assert.equal(codePlan(null), null);
  assert.equal(codePlan(""), null);
});
