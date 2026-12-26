// What this instance keeps of a signed-in user. A change made through another instance, or in core, reaches it
// only when it reads again.
import assert from "node:assert/strict";
import { test } from "node:test";

import { handle, resetLimits } from "../src/handler.ts";
import type { FrontEnv, Query } from "../src/handler.ts";
import { complete } from "./fakes.ts";

const NOW = new Date("2026-10-18T00:00:00Z");
const ENV: FrontEnv = {
  DATABASE_URL: "postgres://example", APP_ENV: "production",
  CORE: { async fetch() { throw new Error("core should not be called"); } },
};

/** How often the user is read for two requests, on a route that takes the kept user. */
const userReads = async (employer: boolean, company: string | null): Promise<number> => {
  resetLimits();
  let reads = 0;
  const query: Query = async (sql) => {
    if (!sql.includes("access_tokens")) {return [];}
    reads += 1;
    return [{ id: "12345678-1234-5678-1234-567812345678", display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
      expires_at: "2099-01-01T00:00:00Z", is_employer: employer, company_id: company, hits: 4, granted: 4 }];
  };
  for (const _ of [1, 2]) {
    const res = await handle(new Request("https://push-be.example/api/v1/ai/models", { headers: { authorization: "Bearer token" } }),
      ENV, { query: complete(query), sleep: async () => {}, now: () => NOW });
    assert.equal(res.status, 200);
  }
  return reads;
};

test("an employer without a company is read again each time, and everybody else is kept", async () => {
  assert.equal(await userReads(true, null), 2);
  assert.equal(await userReads(true, "c1"), 1);
  assert.equal(await userReads(false, null), 1);
});
