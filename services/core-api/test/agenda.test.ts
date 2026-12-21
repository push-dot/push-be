import assert from "node:assert/strict";
import { test } from "node:test";

import { dispatch } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import { kstDayBounds } from "../src/routes/agenda.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const USER: UserRow = {
  id: "12345678-1234-5678-1234-567812345678", displayName: "u", locale: "ko", email: "u@example.com",
  provider: "email", plan: "PRO", subscriptionStatus: "ACTIVE", stripeCustomerId: null, periodEndsAt: null,
  createdAt: "", accountType: "PERSONAL", companyId: null, companyRole: null,
};

const refusal = async (path: string): Promise<[number, string, unknown]> => {
  const url = new URL("https://core.test/api/v1" + path);
  const ctx: Ctx = {
    request: new Request(url, { method: "GET" }), env: {}, rid: "t", url, user: USER,
    now: new Date("2026-12-21T15:30:00Z"),
    deps: { query: async () => { throw new Error("read before the request was checked"); } },
  };
  try {
    const res = await dispatch(ctx, url.pathname);
    return [res.status, "", null];
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    const details = error.details;
    const field = typeof details === "object" && details !== null && "field" in details ? details.field : null;
    return [error.status, error.code, field ?? null];
  }
};

test("the KST day of 2026-12-21T15:30Z starts at 15:00Z and ends 24h later", () => {
  const { start, end } = kstDayBounds(new Date("2026-12-21T15:30:00Z"));
  assert.equal(start.toISOString(), "2026-12-21T15:00:00.000Z");
  assert.equal(end.toISOString(), "2026-12-22T15:00:00.000Z");
});

test("the agenda refuses an unknown tab and a bad cursor before reading", async () => {
  assert.deepEqual(await refusal("/me/agenda?tab=bogus"), [400, "VALIDATION_ERROR", "tab"]);
  assert.deepEqual(await refusal("/me/agenda?tab=needs_me&cursor=nope"), [400, "VALIDATION_ERROR", "cursor"]);
});