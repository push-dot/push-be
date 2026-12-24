import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError } from "../src/http.ts";
import { dispatchSuggestionOutcomes, SUGGESTION_OUTCOME_SUMMARY_SQL } from "../src/routes/check-feedback.ts";
import type { Ctx } from "../src/types.ts";
import { ctxFor, readJson, recorder, USER } from "../test-support/recorder.ts";

const PATH = "/api/v1/me/suggestion-outcomes";
const SUMMARY_PATH = "/api/v1/me/suggestion-outcomes/summary";

type Answer = Parameters<typeof recorder>[0];

const postRequest = (body: unknown, key?: string): Request => {
  const headers = new Headers({ "content-type": "application/json" });
  if (key !== undefined) {headers.set("idempotency-key", key);}
  return new Request("https://core.example" + PATH, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
};

const post = async (body: unknown, key?: string, answer?: Answer) => {
  const { calls, query } = recorder(answer);
  const ctx: Ctx = { ...ctxFor({ query }), request: postRequest(body, key) };
  const res = await dispatchSuggestionOutcomes(ctx, PATH);
  assert.ok(res);
  return { res, calls };
};

const failure = async (body: unknown, key?: string): Promise<[number, string, unknown]> => {
  try {
    await post(body, key);
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    const details = error.details;
    const field = typeof details === "object" && details !== null && "field" in details ? details.field : null;
    return [error.status, error.code, field ?? null];
  }
  throw new Error("expected a validation error");
};

const getSummary = async (url: URL, answer?: Answer) => {
  const { calls, query } = recorder(answer);
  const ctx: Ctx = { ...ctxFor({ query }), request: new Request(url), url };
  const res = await dispatchSuggestionOutcomes(ctx, url.pathname);
  assert.ok(res);
  return { res, calls };
};

test("an outcome is validated like check feedback, and a missing key names idempotencyKey", async () => {
  assert.deepEqual(await failure({ outcome: "accepted" }, "k"), [400, "VALIDATION_ERROR", "itemKey"]);
  assert.deepEqual(await failure({ itemKey: "", outcome: "accepted" }, "k"), [400, "VALIDATION_ERROR", "itemKey"]);
  assert.deepEqual(await failure({ itemKey: "x".repeat(201), outcome: "accepted" }, "k"),
    [400, "VALIDATION_ERROR", "itemKey"]);
  assert.deepEqual(await failure({ itemKey: "k", outcome: "hidden" }, "k"), [400, "VALIDATION_ERROR", "outcome"]);
  assert.deepEqual(await failure({ itemKey: "k", outcome: "accepted", extra: true }, "k"),
    [400, "VALIDATION_ERROR", null]);
  assert.deepEqual(await failure({ itemKey: "k", outcome: "accepted" }), [400, "VALIDATION_ERROR", "idempotencyKey"]);
  assert.deepEqual(await failure({ itemKey: "k", outcome: "accepted" }, "k".repeat(201)),
    [400, "VALIDATION_ERROR", "idempotencyKey"]);
});

test("a new outcome is inserted once per idempotency key and answers 201", async () => {
  const { res, calls } = await post({ itemKey: "suggestion:remote-work", outcome: "accepted" }, "key-1", (sql) =>
    (sql.startsWith("INSERT INTO suggestion_outcomes") ? [{ item_key: "suggestion:remote-work", outcome: "accepted" }] : null));
  assert.equal(res.status, 201);
  assert.deepEqual(await readJson(res), { data: { itemKey: "suggestion:remote-work", outcome: "accepted" } });
  const insert = calls.find((call) => call.sql.startsWith("INSERT INTO suggestion_outcomes"));
  assert.ok(insert);
  assert.match(insert.sql, /ON CONFLICT \(user_id, idempotency_key\) DO NOTHING/);
  assert.deepEqual(insert.params, [USER, "suggestion:remote-work", "accepted", "key-1"]);
});

test("a repeated key answers 200 with the first stored outcome and writes nothing", async () => {
  const { res, calls } = await post({ itemKey: "suggestion:remote-work", outcome: "started" }, "key-1", (sql) =>
    (sql.startsWith("SELECT item_key, outcome FROM suggestion_outcomes") ? [{ item_key: "suggestion:remote-work", outcome: "accepted" }] : null));
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), { data: { itemKey: "suggestion:remote-work", outcome: "accepted" } });
  const insert = calls.find((call) => call.sql.startsWith("INSERT INTO suggestion_outcomes"));
  assert.ok(insert);
  assert.match(insert.sql, /ON CONFLICT \(user_id, idempotency_key\) DO NOTHING/);
});

test("the summary is one constant SQL with totals and the top 100 item keys", async () => {
  const url = new URL(`https://core.example${SUMMARY_PATH}?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z`);
  const { res, calls } = await getSummary(url, () => [
    { section: "totals", item_key: null, accepted: 2, started: 1, dismissed: 1 },
    { section: "item", item_key: "suggestion:a", accepted: 2, started: 1, dismissed: 0 },
    { section: "item", item_key: "suggestion:b", accepted: 0, started: 0, dismissed: 1 },
  ]);
  assert.equal(res.status, 200);
  assert.deepEqual(await readJson(res), {
    data: {
      totals: { accepted: 2, started: 1, dismissed: 1 },
      items: [
        { itemKey: "suggestion:a", accepted: 2, started: 1, dismissed: 0 },
        { itemKey: "suggestion:b", accepted: 0, started: 0, dismissed: 1 },
      ],
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, SUGGESTION_OUTCOME_SUMMARY_SQL);
  assert.match(calls[0].sql, /FROM suggestion_outcomes/);
  assert.match(calls[0].sql, /GROUP BY item_key/);
  assert.match(calls[0].sql, /LIMIT 100/);
  assert.deepEqual(calls[0].params, [USER, "2026-01-01T00:00:00.000Z", "2026-02-01T00:00:00.000Z"]);
});

const summaryFailure = async (query: string): Promise<[number, string, unknown]> => {
  try {
    await getSummary(new URL(`https://core.example${SUMMARY_PATH}${query}`));
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    const details = error.details;
    const field = typeof details === "object" && details !== null && "field" in details ? details.field : null;
    return [error.status, error.code, field ?? null];
  }
  throw new Error("expected a validation error");
};

test("the summary requires a valid window of at most 366 days", async () => {
  assert.deepEqual(await summaryFailure(""), [400, "VALIDATION_ERROR", "from"]);
  assert.deepEqual(await summaryFailure("?from=2026-01-01"), [400, "VALIDATION_ERROR", "to"]);
  assert.deepEqual(await summaryFailure("?from=nope&to=2026-01-02"), [400, "VALIDATION_ERROR", "from"]);
  assert.deepEqual(await summaryFailure("?from=2026-01-02&to=2026-01-01"), [400, "VALIDATION_ERROR", "to"]);
  assert.deepEqual(await summaryFailure("?from=2024-01-01T00:00:00Z&to=2026-01-02T00:00:00Z"),
    [400, "VALIDATION_ERROR", "to"]);
});