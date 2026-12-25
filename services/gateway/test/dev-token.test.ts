import assert from "node:assert/strict";
import { test } from "node:test";

import { requireUser } from "../src/middleware/auth.ts";

test("the development token opens no account outside development", async () => {
  const token = "[REDACTED-SECRET-60ca82c1]";
  const answer = await requireUser(
    new Request("https://gateway.example/api/v1/me", { headers: { authorization: `Bearer ${token}` } }),
    { APP_ENV: "production", DEV_AUTH_TOKEN: token, DEV_USER_ID: "u" },
    // The token is not in the database; only the dev path would read a user.
    // The token is not in the database: only the development path reads a user by id.
    { query: async (sql) => {
      if (sql.includes("rate_limits") && !sql.includes("access_tokens")) {return [{ hits: 1 }];}
      return sql.includes("WHERE u.id = $1::uuid") ? [{ id: "u", created_at: "2026-01-01T00:00:00Z" }] : [];
    } },
    "rid", { user: 60, windowMs: 60_000 }, () => new Date(),
  );
  assert.ok(answer instanceof Response);
  assert.equal(answer.status, 401);
});
