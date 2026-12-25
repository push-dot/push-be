import assert from "node:assert/strict";
import { test } from "node:test";

import { nextBatch } from "../src/middleware/ratelimit-leases.ts";

test("a rate lease grows only after the whole batch was spent", () => {
  assert.equal(nextBatch({ size: 4, remaining: 3, spent: true, expiresAt: 10, bucket: "b", timer: 0, hits: 0, cap: 0 }, 0, 0), 1);
});
