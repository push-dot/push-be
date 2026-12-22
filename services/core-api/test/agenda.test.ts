import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Row } from "../src/db.ts";
import { dispatch } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import { kstDayBounds, OPERATION_TITLES, operationTitle } from "../src/routes/agenda.ts";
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

test("every operation type in the contract has a Korean agenda title", () => {
  const contract: {
    components: { schemas: { Operation: { properties: { type: { description: string } } } } };
  } = JSON.parse(readFileSync(new URL("../../../packages/contracts/openapi.json", import.meta.url), "utf8"));
  const description = contract.components.schemas.Operation.properties.type.description;
  for (const type of description.split(", ")) {
    const title = OPERATION_TITLES.get(type);
    assert.ok(title !== undefined, type);
    assert.doesNotMatch(title, /^[A-Z_]+$/, type);
    assert.match(title, /[가-힣]/, type);
  }
});

test("operationTitle never returns a code", () => {
  const succeeded: Row = { type: "CHAT_MESSAGE", status: "SUCCEEDED" };
  assert.equal(operationTitle(succeeded), "봇과 대화하기");
  const unknown: Row = { type: "SOMETHING_NEW", status: "RUNNING" };
  assert.equal(operationTitle(unknown), "작업");
  const needsInput: Row = {
    type: "CHAT_MESSAGE", status: "NEEDS_INPUT", input_request: { message: "확인해 주세요" },
  };
  assert.equal(operationTitle(needsInput), "확인해 주세요");
  const noMessage: Row = { type: "CHAT_MESSAGE", status: "NEEDS_INPUT", input_request: null };
  assert.equal(operationTitle(noMessage), "봇과 대화하기");
});