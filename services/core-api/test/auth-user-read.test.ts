import assert from "node:assert/strict";
import { test } from "node:test";

import { ctxFor } from "../test-support/recorder.ts";
import type { Row } from "../src/db.ts";
import type { Deps } from "../src/handler.ts";
import { resolveUser } from "../src/routes/auth-session.ts";

const NOW = new Date("2026-11-26T00:00:00Z");

const userRow = () => ({
  id: "u1", display_name: "n", locale: "ko", plan: "FREE", subscription_status: "NONE", stripe_customer_id: null,
  period_ends_at: null, created_at: "2026-01-01T00:00:00Z", is_employer: true, email: "", provider: "",
  company_id: null, company_role: null, token_expires_at: "2026-11-26T00:15:00Z",
});

test("each request reads the user, so a joined company shows in the next one", async () => {
  let state: Row = {};
  let reads = 0;
  const query: Deps["query"] = async () => {
    reads += 1;
    return { rows: [{ ...userRow(), ...state }], rowCount: 1 };
  };
  const read = () => resolveUser({ ...ctxFor({ query }, {}, NOW), request: new Request("https://core.test/api/v1/me") }, "tok");
  assert.equal((await read()).companyId, null);
  state = { company_id: "c1" };
  assert.equal((await read()).companyId, "c1");
  assert.equal(reads, 2);
});
