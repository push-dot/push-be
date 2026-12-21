import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Query } from "../src/db.ts";
import type { CoreEnv } from "../src/handler.ts";
import { HttpError } from "../src/http.ts";
import { actAs } from "../src/internal-auth.ts";
import { decideTool } from "../src/tool-policy.ts";
import type { ToolPolicy } from "../src/tool-policy.ts";

const parseAs = <T>(text: string): T => {
  const parsed: T = JSON.parse(text);
  return parsed;
};

const POLICY = parseAs<ToolPolicy>(
  readFileSync(new URL("../../../packages/contracts/tool-policy.json", import.meta.url), "utf8"),
);

const USER = "12345678-1234-5678-1234-567812345678";
const SECRET = "internal-secret";
const MODE_QUERY = "SELECT to_jsonb(s) ->> 'ai_access_mode' AS mode FROM user_settings s WHERE s.user_id = $1";

// Same fake settings row as read-only-act-as.test.ts; that file keeps its helpers local.
const env = (): CoreEnv => ({ APP_ENV: "production", INTERNAL_API_SECRET: SECRET });
const readOnlyQuery: Query = async (sql) => {
  if (sql === MODE_QUERY) {return { rows: [{ mode: "READ_ONLY" }], rowCount: 1 };}
  return { rows: [], rowCount: 0 };
};

test("decideTool matches every shared vector", () => {
  for (const vector of POLICY.vectors) {
    assert.equal(
      decideTool(vector.mode, vector.tier, POLICY),
      vector.decision,
      `${vector.mode} ${vector.tier}`,
    );
  }
});

test("an unknown mode or tier fails closed", () => {
  assert.equal(decideTool("NOPE", "READ", POLICY), "ASK");
  assert.equal(decideTool("AUTO", "NOPE", POLICY), "ASK");
});

test("READ_ONLY never executes a write tier", () => {
  for (const tier of ["SAFE_WRITE", "RISKY_WRITE"]) {
    assert.notEqual(decideTool("READ_ONLY", tier, POLICY), "EXECUTE", tier);
  }
  assert.equal(POLICY.readOnlyCoreRefusesWrites, true);
});

test("core refuses a READ_ONLY account's AI write before a handler runs", async () => {
  const request = new Request("https://core.example/api/v1/me/profile", {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-push-internal-secret": SECRET,
      "x-push-act-as": USER,
    },
    body: "{}",
  });
  await assert.rejects(actAs(request, env(), readOnlyQuery), (error: unknown) => {
    assert.ok(error instanceof HttpError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "READ_ONLY");
    return true;
  });
});