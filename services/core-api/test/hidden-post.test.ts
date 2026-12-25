// The hiding on the in-memory fake: the reads ask for it and the answers carry the mark.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle } from "../src/handler.ts";
import { resetLimits } from "../src/ratelimit.ts";
import { USER, parseJson, recorder } from "../test-support/recorder.ts";

test("a post read filters by the hiding and answers hidden", async () => {
  resetLimits();
  const { calls, query } = recorder((sql) => (sql.startsWith("SELECT p.id") ? [{ id: "p1", user_id: USER, hidden: true, created_at: "2026-12-24T00:00:00Z" }] : null));
  const res = await handle(new Request("https://core.example/api/v1/posts", { headers: { authorization: "Bearer t" } }), { APP_ENV: "production" }, { query, now: () => new Date("2026-12-25T00:00:00Z") });
  assert.equal(parseJson<{ data: Array<{ hidden: boolean }> }>(await res.text()).data[0]?.hidden, true);
  assert.match(calls.find((c) => c.sql.startsWith("SELECT p.id"))?.sql ?? "", /p\.user_id = \$1 OR NOT \(p\.hidden_at IS NOT NULL/);
});
