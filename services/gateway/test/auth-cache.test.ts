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

/** The company each of two reads of /auth/me answers, when the user joins one between them. */
const companySeen = async (employer: boolean, before: string | null): Promise<Array<string | null>> => {
  resetLimits();
  let company = before;
  const query: Query = async (sql) => (sql.includes("access_tokens")
    ? [{ id: "12345678-1234-5678-1234-567812345678", display_name: "Ada", locale: "ko", created_at: "2026-01-02T03:04:05Z",
      expires_at: "2099-01-01T00:00:00Z", is_employer: employer, company_id: company, hits: 4, granted: 4 }]
    : []);
  const me = async (): Promise<string | null> => {
    const res = await handle(new Request("https://push-be.example/api/v1/auth/me", { headers: { authorization: "Bearer token" } }),
      ENV, { query: complete(query), sleep: async () => {}, now: () => NOW });
    assert.equal(res.status, 200);
    const body: { data: { companyId: string | null } } = JSON.parse(await res.text());
    return body.data.companyId;
  };
  const first = await me();
  company = "after";
  return [first, await me()];
};

test("an employer without a company is read again each time, and everybody else is kept", async () => {
  assert.deepEqual(await companySeen(true, null), [null, "after"]);
  assert.deepEqual(await companySeen(true, "before"), ["before", "before"]);
  assert.deepEqual(await companySeen(false, null), [null, null]);
});
