import assert from "node:assert/strict";
import { test } from "node:test";

import { HttpError, errorOf, rateLimited, secondsToWindowEnd } from "../src/http.ts";

const readJson = async <T>(res: Response): Promise<T> => {
  const body: T = await res.json();
  return body;
};

test("secondsToWindowEnd counts to the end of the current minute window", () => {
  assert.equal(secondsToWindowEnd(Date.UTC(2026, 0, 1, 0, 0, 53)), 7);
});

test("secondsToWindowEnd counts to the end of a longer window", () => {
  assert.equal(secondsToWindowEnd(Date.UTC(2026, 0, 1, 0, 59, 0), 60), 60);
});

test("a rate limited error carries retryAfterSec in the body and retry-after header", async () => {
  const res = errorOf(rateLimited(Date.UTC(2026, 0, 1, 0, 0, 53)), "rid");
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "7");
  const body = await readJson<{ error: { details: { retryAfterSec: number } } }>(res);
  assert.equal(body.error.details.retryAfterSec, 7);
});

test("a 503 with retryAfterSec gets a retry-after header", () => {
  const res = errorOf(new HttpError(503, "TEMPORARILY_UNAVAILABLE", "upstream unavailable", { retryAfterSec: 5 }), "rid");
  assert.equal(res.headers.get("retry-after"), "5");
});

test("a 503 without retryAfterSec gets no retry-after header", () => {
  const res = errorOf(new HttpError(503, "NOT_CONFIGURED", "not configured"), "rid");
  assert.equal(res.headers.get("retry-after"), null);
});