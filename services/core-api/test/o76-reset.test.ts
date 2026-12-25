import assert from "node:assert/strict";
import { test } from "node:test";

import type { QueryResult } from "../src/db.ts";
import { HttpError } from "../src/http.ts";
import { allowChat } from "../src/routes/conversation-messages.ts";
import type { Ctx, UserRow } from "../src/types.ts";

const NOW = new Date("2026-10-22T00:00:00Z");
const USER: UserRow = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Ada",
  locale: "ko",
  email: "ada@example.com",
  provider: "email",
  plan: "FREE",
  subscriptionStatus: "ACTIVE",
  stripeCustomerId: null,
  periodEndsAt: null,
  createdAt: "",
  accountType: "PERSONAL",
  companyId: null,
  companyRole: null,
};

const rows = (list: QueryResult["rows"]): QueryResult => ({ rows: list, rowCount: list.length });

const query: Ctx["deps"]["query"] = async (sql) => {
  if (sql.includes("FROM users")) {return rows([{ plan: "FREE" }]);}
  if (sql.includes("SUM(cost_micro_credits)")) {return rows([{ spent: "1800000" }]);}
  return rows([]);
};

const ctx = (): Ctx => ({
  request: new Request("https://core.example/api/v1/conversations/x/messages/stream", { method: "POST" }),
  url: new URL("https://core.example/api/v1/conversations/x/messages/stream"),
  env: { APP_ENV: "production", MANAGED_AI: "1" },
  deps: { query, now: () => NOW },
  user: USER,
  rid: "rid",
  now: NOW,
  traceId: "trace",
});

test("monthly managed AI exhaustion names when it resets", async () => {
  await assert.rejects(
    () => allowChat(ctx(), { provider: "OPENAI" }),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, 403);
      assert.equal(error.code, "FEATURE_DISABLED");
      const details = error.details;
      assert.ok(typeof details === "object" && details !== null && "resetAt" in details);
      assert.equal(details.resetAt, "2026-11-01T00:00:00.000Z");
      return true;
    },
  );
});